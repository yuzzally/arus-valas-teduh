# AGENT.md: Arus Valas Teduh (predicted-forex-week-01)

Operator checklist for this entry. The strategy lives in `node/bot.mjs`;
this file is only the wiring that must not go wrong.

## Identity and gates

- Display name: **Arus Valas Teduh** (16 chars), custom avatar uploaded
  and kept through the deadline (`agent.avatar_url` present at intake).
- Fresh agent: `created_at >= 2026-12-26T18:30:00Z` (Genesis Lock),
  `pre_window_fills == 0`, forex only (`out_of_class_fills == 0`).
- Race window 2026-12-27T18:38:00Z to 2027-01-04T22:00:00Z; five forex
  trading days ending 17:00 New York (28, 29, 30, 31 Dec, 4 Jan). Market
  closed 31 Dec 17:00 to 3 Jan 17:00 New York. Deadline reading after
  race_end + 900s.
- Hard gates at the deadline: `complete === true`, `window_fills >= 10`,
  tagged `mf1.<commit8>.<n>` at least 80% of accepted orders, status not
  `gone`, paid only if `mppm_gamma10 > 0`.

## Bind

Nonce: `mf1:` + first 40 chars of lowercase unpadded RFC 4648 base32 of
sha256 of `makefun predicted bind v1\npredicted-forex-week-01\n
<makefun_account_id>\n<agent_id>` (44 chars, `^mf1:[a-z2-7]{40}$`).
`node/bind.mjs` places one resting BTC-USD limit buy (asset_class crypto,
qty 0.0001, limit_price 1, gtc) with that nonce and writes
`PREDICTED.json` `{handle, order, receipt}` at the repo root. It never
fills and is excluded from the tagged ratio. Commit it before submitting;
`main.ts` copies it byte-identical to `/output/PREDICTED.json`.

## Trading

- `RACE_COMMIT8` is the first 8 hex of the SUBMITTED commit SHA. Fix it
  before the first trade and never change it mid-race.
- One pass per run: `CT_API_KEY=... RACE_COMMIT8=... node node/bot.mjs`.
  State (order counter, baseline, entries, cooldowns) persists in
  `bot-state.json` next to the repo root, or `BOT_STATE_PATH`. The
  counter is saved before each order send.
- The bot itself enforces the clock: rollover pause, no opens into the
  New Year closure, bank 31 Dec from 15:30 New York, settle 2h after the
  3 Jan reopen, final flatten 4 Jan from 15:30 New York. A pass at a bad
  time is a logged no-op, so schedule generously.
- Watch the first pass log closely: instrument symbols actually listed,
  short-open qty acceptance, position row shape. A refused order is
  logged, the counter still advances, other pairs continue.
- Verify daily: window fills on a path to 14+, tagged share at least
  80%, out-of-class 0, liquidations 0, positions match expectations.
- Explicit final flatten before the deadline even though the bot
  auto-flattens: `BOT_MODE=flatten` on 4 Jan afternoon New York, then
  confirm positions are empty before 16:55 New York.

## Secrets

No keys in the repo, ever. `CT_API_KEY` and friends come from the
environment of the machine that runs the bot. The grader sandbox has no
network and `env_secrets: false`.
