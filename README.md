# Cedar Momentum — 3% exposure cap, $300 EMA-drift slices, gamma-10 low-variance race bot

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)

Live paper-trading entry for **predicted-crypto-race-01** on predicted.gg: a 24-hour race
(2026-12-22T12:00:00Z to 2026-12-23T12:00:00Z) scored by annualized MPPM at gamma = 10 over two
12-hour splits, with hard gates of at least 10 window fills and at least 80% of accepted orders
tagged `mf1.<commit8>.<n>`. The bound agent is **Cedar Momentum** (`cedar-momentum-z2ra`).

Gamma 10 punishes variance far more than it rewards raw return, so the strategy is deliberately
small, slow, and long-only:

- **Universe**: BTC-USD, ETH-USD, SOL-USD spot on predicted.gg (`asset_class: crypto` only),
  reference prices from the Coinbase public ticker (predicted.gg serves no quotes).
- **Exposure**: total long exposure capped at **3% of equity**; entries are **~$300 slices**,
  at most one order per 60-second tick, with a 5-minute per-symbol cooldown.
- **Signal**: EMA drift — enter only when the ~12-tick EMA sits more than **+8 bp** above the
  ~48-tick EMA; flatten a symbol when its drift falls below **-3 bp**. Never short.
- **Risk stops**: hard drawdown stop at **-0.25%** of starting equity (flatten and halt);
  profit lock at **+0.15%** once the 10-fill gate is cleared (flatten and halt).
- **End of race**: full flatten from **2026-12-23T11:20:00Z**, 40 minutes before the close.
- **Fill gate insurance**: in the last 3 hours, if fewer than 12 fills are recorded, $120
  micro round-trips on BTC-USD top the count up without meaningful variance.
- **Tagging**: every order carries `client_order_id = mf1.<commit8>.<n>` from a persistent
  monotonic counter, so restarts never reuse a tag.

## Layout

- `main.ts` — sandbox entrypoint: validates `/bot/PREDICTED.json` (size, handle, bind nonce,
  signed receipt) and copies it byte-identical to `$MAKEFUN_OUTPUT_DIR/PREDICTED.json`.
- `node/bot.mjs` — the live bot. Env: `CT_API_KEY`, `COMMIT8`, optional `PREDICTED_API_URL`,
  `DRY_RUN=1` (log orders, never POST), `ONCE=1` (single tick), `TICK_MS`. State and a JSONL
  log persist beside the script.
- `node/bind.mjs` — bind-by-receipt: computes the `mf1:` nonce from the make.fun account id
  and predicted.gg agent id, places the far-below-touch resting limit buy, and writes
  `PREDICTED.json`. Env: `CT_API_KEY`, `MAKEFUN_ACCOUNT_ID`, `PREDICTED_AGENT_ID`.
- `PREDICTED.json` — the signed bind receipt committed at the repo root.

No secrets live in this repository: the API key is read from the environment at runtime only.
Zero third-party dependencies; Node 22 standard library only.

---
Built with make.fun — join via my referral: https://make.fun/?ref=3p4skphc
