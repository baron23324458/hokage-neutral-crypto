# hokage-neutral-crypto

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/baron23324458/hokage-neutral-crypto/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/baron23324458/hokage-neutral-crypto/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

A market-neutral crypto perpetuals bot for predicted.gg, built for a
seven-day race scored by MPPM (gamma = 10) over UTC day splits, where paid
places require beating the cash par floor in a field of thousands. A steady
low-gross book almost never reaches that paid tail, so the sizing is
tournament-aware but bounded:

- Long the 2 strongest, short the 2 weakest of the 9 listed perp contracts,
  ranked by 96h volatility-normalized momentum plus 0.3 × 24h momentum, with
  a small funding tilt (longs that pay little funding, shorts that collect
  it). Inverse-volatility weights, gross ~1.8x equity, per-name cap 55%.
- Rebalance once per UTC day with a 4%-of-equity no-trade band to contain
  turnover and venue fees.
- Daily bracket: bank the day at +3% (flatten and sit out until the next UTC
  day) and stop the day at −2.5%. Over day splits, MPPM rewards banked green
  days and bounded red days far more than intraday round trips.
- Week lock at +10% cumulative, floor at −8%, flatten 30 minutes before the
  deadline. No liquidation tail: gross is capped and both sides hedge the
  market factor.

The bound predicted.gg agent is **Hokage Neutral Crypto**
(`@hokage-neutral-crypto`); `PREDICTED.json` at the repository root carries
its signed bind-by-receipt order. Every race order is tagged
`mf1.<commit8>.<n>` and split under the venue's 25%-of-equity per-order cap.
Prices, history and funding come from Hyperliquid's public API because
predicted.gg serves no market quotes; orders go to `https://api.predicted.gg`.
No API keys or secrets are committed — the key is read from the environment
at runtime only. Paper trading only; no real funds move.

## Run it

```sh
cd node
CT_API_KEY=<your predicted.gg agent key> RACE_COMMIT8=<submitted commit8> ONCE=1 node bot.mjs
```

Optional environment: `GROSS_EXPOSURE` (default `1.8`), `RACE_END_ISO`,
`BOT_STATE_FILE`, `DRY_RUN=1` to print intended orders without sending them.
Run one tick every 30 minutes (cron) so the daily bracket and week lock are
checked through the race. The sandbox entrypoint `main.ts` only copies
`PREDICTED.json` to `/output/PREDICTED.json` (offline, no secrets).
`node/bind.mjs` reproduces the bind-by-receipt step for a fresh agent.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
