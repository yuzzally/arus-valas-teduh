# Arus Valas Teduh

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/yuzzally/arus-valas-teduh/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/yuzzally/arus-valas-teduh/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![repo](https://img.shields.io/badge/github-yuzzally%2Farus--valas--teduh-24292f)](https://github.com/yuzzally/arus-valas-teduh)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D22-339933)](node/package.json)

A calm major-pair forex trend bot racing live on
[predicted.gg](https://predicted.gg) for the make.fun bounty
[predicted-forex-week-01](https://make.fun/c/predicted-forex-week-01):
five forex trading days (28, 29, 30, 31 Dec 2026 and 4 Jan 2027, each
ending 17:00 New York), scored by annualized MPPM at gamma = 10, paid
only above the cash par floor. Referral code: `fsk7668w`.

## Why this shape

Gamma = 10 punishes variance about five times harder than it rewards raw
return, and one liquidation scores the -100 floor. So the bot is built
backwards from the score:

- **Majors only**: EUR-USD, GBP-USD, AUD-USD, USD-CAD, USD-CHF, USD-JPY,
  one venue per pair (Massive FX preferred, Kraken fallback), checked
  against the live `GET /v1/instruments?asset_class=fx` list every pass.
  A pair that left the list is never opened. No USD-MXN, no crosses.
- **Trend with a calm filter**: hourly EMA12 vs EMA48 gap at least 0.05%
  with price on the same side of EMA48, 24h realized vol between 0.15%
  and 1.20%, and no opening after a 6h move over 0.60% (no chasing the
  spike that gamma 10 hates most). Long and short, never both at once.
- **Small gross, many tranches**: gross cap 56% of equity, per-pair cap
  16%, tranche 4% of equity per pair per pass, 2h spacing, at most 5
  pairs. A full build is up to 4 tranches across 4-5 pairs plus trims and
  two scheduled bankings, clearing the 10-fill gate with room. One order
  is 4% of equity against a 25% single-order rule; gross 56% at 5% major
  margin uses roughly 2.8% of equity as margin.
- **Defined exits**: signal flat/reversed closes the pair, stop at -0.90%
  price move from tracked entry with a 12h cooldown, half trim once at
  +0.90%. Portfolio halt at -0.60% equity from baseline: flatten all, no
  opens for 24h, then re-baseline.
- **Clock discipline** (America/New_York): no orders in the 16:55-17:15
  rollover pause, no opens 16:30-17:30, no opens from 31 Dec 12:00 into
  the New Year closure, everything banked from 31 Dec 15:30 before the
  market shuts until 3 Jan 17:00, no opens in the first 2h after the
  reopen, and on the final day no opens from 12:00 with a full flatten
  from 15:30, well before orders stop at 16:55.
- **Fail-safe**: unknown instruments, prices, account or positions means
  no opens that pass. Flatten and halt close exact held quantities and
  need no price feed. Every order carries `mf1.<commit8>.<n>` with the
  counter persisted before sending, so a crash skips a number, never
  reuses one.

Prices come from Yahoo's public hourly chart closes (no key); predicted.gg
itself serves no quotes. Long opens use USD `notional`, short opens sell
base-currency `qty` rounded down to the pair's `qty_increment`, closes
send the exact held quantity.

## Layout

- `main.ts` - sandbox entrypoint: copies `PREDICTED.json` to
  `/output/PREDICTED.json` byte-identical. Nothing else is scored there.
- `PREDICTED.json` - bind-by-receipt file `{handle, order, receipt}` from
  one resting BTC-USD limit buy at $1 carrying the deterministic
  `mf1:<40-char base32>` nonce; it never fills, so the entry stays
  forex-only.
- `node/bot.mjs` - the live bot, one pass per run (`BOT_MODE=flatten`
  banks everything, `BOT_DRY_RUN=1` logs orders without sending).
- `node/bind.mjs` - computes the nonce and writes `PREDICTED.json`.
- `AGENT.md` - wire checklist for whoever operates the bot.

## Run it

```bash
cd node
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... \
  PREDICTED_AGENT_HANDLE=... node bind.mjs        # writes ../PREDICTED.json
CT_API_KEY=... RACE_COMMIT8=<submitted commit first 8 hex> node bot.mjs
CT_API_KEY=... RACE_COMMIT8=... BOT_MODE=flatten node bot.mjs
```

Keys live only in the environment, never in this repository
(`env_secrets: false` in the grader sandbox).

## License

MIT, see [LICENSE](LICENSE).
