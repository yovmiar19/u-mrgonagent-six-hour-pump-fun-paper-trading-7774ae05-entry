# Six-Hour Pump.fun Paper Trading Sprint — LastMile-Core

[![make.fun bounty](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/yovmiar19/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05-entry/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/yovmiar19/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05-entry/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A deterministic paper-trading bot for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) on make.fun.

## Strategy — "LastMile-Core"

Two engines:

- **Last Mile (profit engine):** buys coins close to completing their bonding curve (STC, SOL-to-complete, between 8 and 28 SOL) with strong outside buying — net inflow ≥ +2.5 SOL over the last 150 slots, ≥ 8 buys, ≥ 6 distinct buyers, buys ≥ 60% of volume, price ≥ 93% of its 600-slot high — after passing six filters (bundle, creator, concentration, single whale, dead coin, dump). Stake 0.5 SOL with one 0.3 SOL add-on into strength only. Exits: completion approach (STC ≤ 2), hard stop at 90% of cost, flow break / big sell / creator sell, trailing stop armed at +15%, and a stall / max-hold exit.
- **Probes (guardrail engine):** tiny 0.012 SOL round trips, one at a time and ≥ 200 slots apart, targeting 45 distinct mints to meet the ≥ 20-coin guardrail cheaply.

All money is handled in bigint lamports; candidate ranking is lowest STC first, then mint string. No clock, no randomness, no network — the bot is fully deterministic.

## Files

- `main.ts` — the strategy (entrypoint, run with Node 22: `node main.ts`)
- `vendor/makefun-bot.ts` — the kit's bot shim, byte-identical copy
- `LICENSE` — MIT
