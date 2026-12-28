// Arus Valas Teduh: a calm major-pair forex trend bot for predicted-forex-week-01.
// Revision pass 28 Dec: re-checked caps and flatten window before submit.
// Node 22+, standard library only. Runs on the entrant's own machine against
// predicted.gg; the make.fun sandbox only copies PREDICTED.json (see ../main.ts).
//
// Idea in one line: gamma=10 MPPM pays for steady small gains and punishes
// variance hard, so this bot trades only liquid major pairs, only with a
// confirmed hourly trend, at a gross size far below the margin limit, and it
// banks everything before the New Year / weekend closure and before the end.
//
// Universe (USD majors only, one venue per pair, Massive FX preferred because
// its list also carries USD-CHF and USD-JPY; Kraken fallback for the four
// pairs Kraken lists). The live list is read from
// GET /v1/instruments?asset_class=fx on every pass; a pair that is not listed
// is never opened (it may still be closed). If the instruments call fails,
// the pass opens nothing: unknown listing state means no new risk.
//
// Signal (public Yahoo hourly closes, 10 days, no key): EMA12 vs EMA48 gap
// at least 0.05% with price on the same side of EMA48, 24h realized vol
// between 0.15% and 1.20%, and no chase after a 6h move over 0.60%.
// Long and short both allowed; never both at once in one pair.
//
// Sizing (fractions of equity, notional): gross cap 56%, per-pair cap 16%,
// tranche 4% per pair per pass, at most 5 pairs, tranche spacing 2 hours.
// A full build is up to 4 tranches x 4-5 pairs of opening fills, plus trims
// and the two scheduled bankings, which clears the 10-fill gate with room.
// One order is 4% of equity, far under the 25% single-order rule, and gross
// 56% at 5% major margin uses about 2.8% of equity as margin, so a
// liquidation (score floor -100) is out of reach barring a ~90% pair move.
//
// Exits: signal flat or reversed closes the pair (a reversal may reopen the
// other way on a later pass, never the same pass), stop at -0.90% price move
// from tracked entry with a 12h pair cooldown, half trim once at +0.90%.
// Portfolio halt: equity -0.60% from the first-seen baseline flattens all
// and stops opens for 24h, then re-baselines.
//
// Clock rules (America/New_York, the forex day ends 17:00):
// - no orders at all in the daily rollover pause 16:55-17:15, and no opens
//   16:30-17:30 (rollover spreads plus overnight financing cut);
// - market closed Thu 31 Dec 17:00 to Sun 3 Jan 17:00: no opens from
//   31 Dec 12:00, flatten everything from 31 Dec 15:30 (bank before the
//   gap, pay no weekend financing), no opens until 3 Jan 19:00;
// - final day Mon 4 Jan: no opens from 12:00, flatten from 15:30, well
//   before orders stop at 16:55 and the 17:00 deadline.
//
// Fail-safe: any unknown data (instruments, prices, account, positions)
// means no opens that pass. Flatten and halt never need a price feed: they
// close exact held quantities. Every order is tagged mf1.<commit8>.<n>
// with a counter persisted to the state file BEFORE the order is sent, so a
// crash can skip a number but never reuse one.
//
// Env: CT_API_KEY, RACE_COMMIT8 (required); PREDICTED_API_URL or CT_API_URL,
// BOT_STATE_PATH, BOT_MODE=pass|flatten, BOT_DRY_RUN=1, ONCE=1 (optional).

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const RACE_END_MS = Date.parse('2027-01-04T22:00:00Z'); // 4 Jan 17:00 New York
const CLOSE_START_MS = Date.parse('2026-12-31T22:00:00Z'); // 31 Dec 17:00 New York
const REOPEN_MS = Date.parse('2027-01-03T22:00:00Z'); // 3 Jan 17:00 New York

const GROSS_CAP = 0.56;
const PAIR_CAP = 0.16;
const TRANCHE = 0.04;
const MAX_PAIRS = 5;
const TRANCHE_SPACING_MS = 2 * 60 * 60 * 1000;
const MIN_GAP = 0.0005; // EMA12/EMA48 gap, 0.05%
const VOL_MIN = 0.0015; // 24h realized vol floor, 0.15%
const VOL_MAX = 0.012; // 24h realized vol ceiling, 1.20%
const CHASE_MAX = 0.006; // skip opens after a 6h move over 0.60%
const STOP_MOVE = 0.009; // -0.90% price move from entry
const TRIM_MOVE = 0.009; // +0.90% price move: trim half once
const HALT_DRAWDOWN = 0.006; // -0.60% equity from baseline
const COOLDOWN_MS = 12 * 60 * 60 * 1000;

// pair -> Yahoo symbol for hourly closes. USD-base pairs use Yahoo's
// XXX=X form, which quotes USD/XXX exactly as predicted.gg lists them.
const PAIRS = [
  { pair: 'EUR-USD', yahoo: 'EURUSD=X' },
  { pair: 'GBP-USD', yahoo: 'GBPUSD=X' },
  { pair: 'AUD-USD', yahoo: 'AUDUSD=X' },
  { pair: 'USD-CAD', yahoo: 'CAD=X' },
  { pair: 'USD-CHF', yahoo: 'CHF=X' },
  { pair: 'USD-JPY', yahoo: 'JPY=X' },
];
const VENUES = ['MASSIVE_FX', 'KRAKEN'];

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return body ? JSON.parse(body) : {};
}

async function publicJson(url) {
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

// ---- clock (New York) -----------------------------------------------------

function nyParts(nowMs) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const p = {};
  for (const part of fmt.formatToParts(new Date(nowMs))) p[part.type] = part.value;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    minutes: Number(p.hour) * 60 + Number(p.minute),
  };
}

/** What the clock allows right now: {orders, opens, flatten, why}. */
function clockRules(nowMs) {
  const ny = nyParts(nowMs);
  const mins = ny.minutes;
  if (nowMs >= RACE_END_MS) return { orders: false, opens: false, flatten: false, why: 'race over' };
  if (nowMs >= CLOSE_START_MS && nowMs < REOPEN_MS) {
    return { orders: false, opens: false, flatten: false, why: 'New Year / weekend closure' };
  }
  if (mins >= 16 * 60 + 55 && mins < 17 * 60 + 15) {
    return { orders: false, opens: false, flatten: false, why: 'daily rollover pause 16:55-17:15 NY' };
  }
  // Bank before the long closure and before the deadline.
  if (ny.date === '2026-12-31' && mins >= 15 * 60 + 30) {
    return { orders: true, opens: false, flatten: true, why: 'bank before New Year closure' };
  }
  if (ny.date === '2027-01-04' && mins >= 15 * 60 + 30) {
    return { orders: true, opens: false, flatten: true, why: 'final flatten before 17:00 NY deadline' };
  }
  let opens = true;
  let why = 'open';
  if (mins >= 16 * 60 + 30 && mins < 17 * 60 + 30) { opens = false; why = 'rollover window, no opens'; }
  if (ny.date === '2026-12-31' && mins >= 12 * 60) { opens = false; why = 'no opens into the closure'; }
  if (nowMs >= REOPEN_MS && nowMs < REOPEN_MS + 2 * 60 * 60 * 1000) { opens = false; why = 'first 2h after reopen, let spreads settle'; }
  if (ny.date === '2027-01-04' && mins >= 12 * 60) { opens = false; why = 'final day afternoon, no opens'; }
  return { orders: true, opens, flatten: false, why };
}

// ---- state ----------------------------------------------------------------

function loadState(path) {
  const fresh = { counter: 0, baselineEquity: null, haltUntil: 0, entries: {}, lastTranche: {}, cooldownUntil: {}, trimmed: {} };
  if (!existsSync(path)) return fresh;
  try {
    return { ...fresh, ...JSON.parse(readFileSync(path, 'utf8')) };
  } catch {
    log(`state file unreadable, starting fresh: ${path}`);
    return fresh;
  }
}

function saveState(path, state) {
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

// ---- market data ----------------------------------------------------------

async function hourlyCloses(yahooSymbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?range=10d&interval=1h`;
  const doc = await publicJson(url);
  const result = doc?.chart?.result?.[0];
  const closes = result?.indicators?.quote?.[0]?.close;
  if (!Array.isArray(closes)) throw new Error(`no closes for ${yahooSymbol}`);
  const clean = closes.filter((c) => Number.isFinite(c) && c > 0);
  if (clean.length < 60) throw new Error(`only ${clean.length} closes for ${yahooSymbol}`);
  return clean;
}

function ema(values, span) {
  const k = 2 / (span + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i += 1) out = values[i] * k + out * (1 - k);
  return out;
}

/** Trend read for one pair; side +1 long, -1 short, 0 flat, plus diagnostics. */
function trendRead(closes) {
  const price = closes[closes.length - 1];
  const fast = ema(closes, 12);
  const slow = ema(closes, 48);
  const gap = (fast - slow) / slow;
  const rets = [];
  for (let i = closes.length - 24; i < closes.length; i += 1) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const vol24 = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length) * Math.sqrt(24);
  const move6h = price / closes[closes.length - 7] - 1;
  let side = 0;
  if (gap >= MIN_GAP && price > slow) side = 1;
  if (gap <= -MIN_GAP && price < slow) side = -1;
  const calm = vol24 >= VOL_MIN && vol24 <= VOL_MAX && Math.abs(move6h) <= CHASE_MAX;
  return { price, gap, vol24, move6h, side: calm ? side : 0, rawSide: side, calm };
}

// ---- positions ------------------------------------------------------------

/** Normalize one position row defensively; qty signed (+ long, - short). */
function readPosition(row) {
  const symbol = String(row.symbol ?? '');
  let qty = Number(row.qty ?? row.quantity ?? 0);
  const sideText = String(row.side ?? row.direction ?? '').toLowerCase();
  if (qty > 0 && (sideText === 'short' || sideText === 'sell')) qty = -qty;
  const avgEntry = Number(row.avg_entry_price ?? row.average_entry_price ?? row.entry_price ?? NaN);
  return { symbol, qty, qtyText: String(Math.abs(qty)), avgEntry: Number.isFinite(avgEntry) && avgEntry > 0 ? avgEntry : null };
}

/** USD value of one unit of base currency at `price`. */
function unitUsd(pair, price) {
  const [base, quote] = pair.split('-');
  if (quote === 'USD') return price;
  if (base === 'USD') return 1;
  throw new Error(`${pair} has no USD side`);
}

function roundDownTo(value, increment) {
  if (!(increment > 0)) return value;
  return Math.floor(value / increment + 1e-9) * increment;
}

function qtyString(value) {
  return value.toFixed(6).replace(/\.?0+$/, '') || '0';
}

// ---- orders ---------------------------------------------------------------

async function sendOrder(ctx, order, why) {
  ctx.state.counter += 1;
  saveState(ctx.statePath, ctx.state); // persist the number before sending
  const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.counter}`;
  const payload = { client_order_id: clientOrderId, asset_class: 'fx', type: 'market', time_in_force: 'gtc', ...order };
  if (ctx.dryRun) {
    log(`DRY ${why}: ${JSON.stringify(payload)}`);
    return true;
  }
  try {
    const accepted = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/orders', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const status = accepted.order?.status ?? 'accepted';
    log(`${why}: ${payload.side} ${payload.symbol} ${payload.notional ? `$${payload.notional}` : `qty ${payload.qty}`} id=${clientOrderId} status=${status}`);
    return true;
  } catch (err) {
    log(`${why}: order refused for ${payload.symbol}: ${err.message}`);
    return false;
  }
}

/** Close a whole position at its exact held quantity; needs no price. */
async function closePosition(ctx, pos, why) {
  if (!(Math.abs(pos.qty) > 0)) return false;
  return sendOrder(ctx, {
    symbol: pos.symbol,
    side: pos.qty > 0 ? 'sell' : 'buy',
    qty: qtyString(Math.abs(pos.qty)),
  }, why);
}

// ---- one pass -------------------------------------------------------------

async function pass(ctx) {
  const now = Date.now();
  const clock = clockRules(now);
  log(`pass: ${clock.why} (orders=${clock.orders} opens=${clock.opens} flatten=${clock.flatten})`);
  if (!clock.orders && ctx.mode !== 'flatten') return;
  if (!clock.orders && ctx.mode === 'flatten') {
    log('flatten requested but the market takes no orders right now; nothing sent');
    return;
  }

  const [account, posDoc] = await Promise.all([
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/account'),
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? account.balance ?? NaN);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('account equity unavailable');
  const positions = new Map();
  for (const row of posDoc.items ?? posDoc.positions ?? []) {
    const pos = readPosition(row);
    if (pos.symbol && Math.abs(pos.qty) > 0) positions.set(pos.symbol, pos);
  }
  log(`equity ${equity.toFixed(2)}, open positions ${positions.size}`);

  if (ctx.mode === 'flatten' || clock.flatten) {
    for (const pos of positions.values()) await closePosition(ctx, pos, 'flatten');
    ctx.state.entries = {};
    ctx.state.trimmed = {};
    saveState(ctx.statePath, ctx.state);
    return;
  }

  // Portfolio halt.
  if (ctx.state.baselineEquity === null) {
    ctx.state.baselineEquity = equity;
    saveState(ctx.statePath, ctx.state);
  }
  if (now < ctx.state.haltUntil) {
    log(`halted until ${new Date(ctx.state.haltUntil).toISOString()}; managing exits only`);
  } else if (equity <= ctx.state.baselineEquity * (1 - HALT_DRAWDOWN)) {
    log(`halt: equity ${equity.toFixed(2)} is ${(100 * (1 - equity / ctx.state.baselineEquity)).toFixed(2)}% under baseline; flattening, no opens for 24h`);
    for (const pos of positions.values()) await closePosition(ctx, pos, 'halt flatten');
    ctx.state.haltUntil = now + 24 * 60 * 60 * 1000;
    ctx.state.baselineEquity = equity;
    ctx.state.entries = {};
    ctx.state.trimmed = {};
    saveState(ctx.statePath, ctx.state);
    return;
  }
  const halted = now < ctx.state.haltUntil;

  // Live instrument list; unknown list means no opens (exits still run).
  let listed = null;
  try {
    const doc = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/instruments?asset_class=fx');
    const rows = doc.items ?? doc.instruments ?? (Array.isArray(doc) ? doc : []);
    listed = new Map(rows.map((r) => [String(r.symbol), r]));
    log(`instruments listed: ${listed.size}`);
  } catch (err) {
    log(`instruments fetch failed (${err.message}); no opens this pass`);
  }

  // Trend reads; a pair with no data is flat for opens and unmanaged for
  // signal exits, but stop/trim also need its price, so it is simply held.
  const reads = new Map();
  for (const { pair, yahoo } of PAIRS) {
    try {
      reads.set(pair, trendRead(await hourlyCloses(yahoo)));
    } catch (err) {
      log(`${pair}: price data unavailable (${err.message}); held, not opened`);
    }
  }

  // Exits first, on every held pair we can price.
  const heldPairs = new Set();
  for (const pos of positions.values()) {
    const pair = pos.symbol.split('.')[0];
    heldPairs.add(pair);
    const read = reads.get(pair);
    if (!read) continue;
    const heldSide = pos.qty > 0 ? 1 : -1;
    const entry = pos.avgEntry ?? ctx.state.entries[pos.symbol]?.price ?? null;
    const move = entry ? heldSide * (read.price / entry - 1) : null;
    if (move !== null && move <= -STOP_MOVE) {
      if (await closePosition(ctx, pos, `stop ${pair} ${(move * 100).toFixed(2)}%`)) {
        ctx.state.cooldownUntil[pair] = now + COOLDOWN_MS;
        delete ctx.state.entries[pos.symbol];
        delete ctx.state.trimmed[pos.symbol];
        positions.delete(pos.symbol);
        heldPairs.delete(pair);
      }
      continue;
    }
    if (read.side !== heldSide) {
      // Flat or reversed signal: close. A reversal reopens on a later pass.
      if (await closePosition(ctx, pos, `signal exit ${pair}`)) {
        delete ctx.state.entries[pos.symbol];
        delete ctx.state.trimmed[pos.symbol];
        positions.delete(pos.symbol);
        heldPairs.delete(pair);
      }
      continue;
    }
    if (move !== null && move >= TRIM_MOVE && !ctx.state.trimmed[pos.symbol]) {
      const half = Math.abs(pos.qty) / 2;
      const sent = await sendOrder(ctx, {
        symbol: pos.symbol,
        side: pos.qty > 0 ? 'sell' : 'buy',
        qty: qtyString(half),
      }, `trim half ${pair} +${(move * 100).toFixed(2)}%`);
      if (sent) ctx.state.trimmed[pos.symbol] = true;
    }
  }
  saveState(ctx.statePath, ctx.state);

  if (!clock.opens || halted || !listed) {
    log('opens skipped this pass');
    return;
  }

  // Gross exposure after exits, valued at signal prices where known.
  let gross = 0;
  for (const pos of positions.values()) {
    const pair = pos.symbol.split('.')[0];
    const read = reads.get(pair);
    if (read) gross += Math.abs(pos.qty) * unitUsd(pair, read.price);
  }

  const candidates = PAIRS
    .map(({ pair }) => ({ pair, read: reads.get(pair) }))
    .filter(({ pair, read }) => read && read.side !== 0 && now >= (ctx.state.cooldownUntil[pair] ?? 0))
    .sort((a, b) => Math.abs(b.read.gap) / b.read.vol24 - Math.abs(a.read.gap) / a.read.vol24);

  let pairCount = heldPairs.size;
  for (const { pair, read } of candidates) {
    const symbol = VENUES.map((v) => `${pair}.${v}`).find((s) => listed.has(s));
    if (!symbol) {
      log(`${pair}: not in the live fx list; skipped`);
      continue;
    }
    const pos = positions.get(symbol);
    const heldSide = pos ? (pos.qty > 0 ? 1 : -1) : 0;
    if (heldSide !== 0 && heldSide !== read.side) continue; // never both ways
    if (!pos && pairCount >= MAX_PAIRS) continue;
    if (now - (ctx.state.lastTranche[pair] ?? 0) < TRANCHE_SPACING_MS) continue;

    const unit = unitUsd(pair, read.price);
    const heldNotional = pos ? Math.abs(pos.qty) * unit : 0;
    const room = Math.min(
      equity * TRANCHE,
      equity * PAIR_CAP - heldNotional,
      equity * GROSS_CAP - gross,
    );
    if (room < equity * 0.01) continue;

    const spec = listed.get(symbol) ?? {};
    const minQty = Number(spec.min_qty ?? 0);
    const increment = Number(spec.qty_increment ?? 0);
    let sent = false;
    if (read.side > 0) {
      // Long opens by USD notional, the starter-proven field for buys.
      sent = await sendOrder(ctx, { symbol, side: 'buy', notional: room.toFixed(2) }, `open/add long ${pair} gap ${(read.gap * 100).toFixed(3)}% vol ${(read.vol24 * 100).toFixed(2)}%`);
    } else {
      // Short opens sell base-currency qty, rounded down to the pair step.
      let qty = room / unit;
      qty = roundDownTo(qty, increment);
      if (minQty > 0 && qty < minQty) {
        log(`${pair}: tranche qty ${qty} under min_qty ${minQty}; skipped`);
        continue;
      }
      sent = await sendOrder(ctx, { symbol, side: 'sell', qty: qtyString(qty) }, `open/add short ${pair} gap ${(read.gap * 100).toFixed(3)}% vol ${(read.vol24 * 100).toFixed(2)}%`);
    }
    if (sent) {
      ctx.state.lastTranche[pair] = now;
      gross += room;
      if (!pos) pairCount += 1;
      const prev = ctx.state.entries[symbol];
      const prevNotional = prev ? prev.notional : 0;
      ctx.state.entries[symbol] = {
        price: prev ? (prev.price * prevNotional + read.price * room) / (prevNotional + room) : read.price,
        notional: prevNotional + room,
        side: read.side,
      };
      saveState(ctx.statePath, ctx.state);
    }
  }
  log(`pass done; gross about ${(100 * gross / equity).toFixed(1)}% of equity, counter ${ctx.state.counter}`);
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('CT_API_KEY is required');
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from the submitted commit SHA');
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const statePath = process.env.BOT_STATE_PATH?.trim() || resolve(here, '..', 'bot-state.json');
  const ctx = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey,
    commit8,
    statePath,
    state: loadState(statePath),
    mode: process.env.BOT_MODE === 'flatten' ? 'flatten' : 'pass',
    dryRun: process.env.BOT_DRY_RUN === '1',
  };
  log(`Arus Valas Teduh starting (mode=${ctx.mode} dry=${ctx.dryRun} commit8=${commit8})`);
  await pass(ctx);
  saveState(statePath, ctx.state);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
