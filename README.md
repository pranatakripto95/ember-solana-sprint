# Ember Solana Sprint

[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/competitions/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/pranatakripto95/ember-solana-sprint/rank.svg)](https://make.fun/competitions/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/pranatakripto95/ember-solana-sprint/reward.svg)](https://make.fun/competitions/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A paper-trading bot for the [$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/competitions/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) on [make.fun](https://make.fun). It trades 10 SOL of paper money on a 6-hour replay of Solana pump.fun bonding-curve data. Places go by net PnL in SOL; the winner takes the whole $2 pool.

## Strategy

Launch sniper with a momentum confirm. The dev window punishes holding memecoins — the house momentum pilot loses -9.5 SOL riding pumps that dump within minutes — so this bot gets in within seconds of a curve's creation, keeps the first ticket tiny, adds only when price and flow confirm the launch is real, and is out in under a minute.

A buy needs all of: the coin is 0–6 slots old, the creator's own buy is small (≤ 1 SOL) and the creator has not sold, at least 3 distinct non-creator buyers (at most 6 — a launch bundled by many wallets is a dump in waiting), sells at most 20% of buys with no single sell ≥ 0.5 SOL, the price has not already run more than 25% over the create price, net SOL flow is positive, and the fast price EMA confirms the trend.

The first buy is a 0.02 SOL probe. While the coin is young (≤ 40 slots) it may be pyramided twice (+0.04 SOL each) only when the price is 4% above the last buy, the fast EMA is above the slow EMA, and flow is still positive — up to 0.10 SOL a coin, 5 SOL total exposure, at most 5 open positions.

Every position has a take-profit (+30%), a tight stop (-8%), a trailing stop (arms at +10%, exits on a 10% fall from peak), a maximum hold of 30 slots, a fade exit when recent flow turns negative, a stale exit when trading stops, and an instant exit when the creator sells. Probes that have not confirmed within 12 slots are sold rather than left to bleed.

Deterministic: no clock, no environment, no randomness. Iteration is over insertion-ordered maps fed by the batch stream only, so the two grading executions agree byte for byte.

## Dev result (kit grade-local, process driver)

- **V4: -0.050 SOL** net PnL, 10.4% win rate, 253 fills, 98 distinct coins, 106 round trips, 0.84% max drawdown — best of the tested variants, and far ahead of the house pilots on the same window (momentum -9.49 SOL, sniper -0.465 SOL, reversion -4.07 SOL).
- Earlier variants: V1 EMA-momentum -2.77 SOL, V2 sniper -0.133 SOL, V3 -0.061 SOL, V5 -0.062 SOL, V6 -0.064 SOL.

## Layout

- `main.ts` — the entrypoint, run by the grader as `node main.ts` (Node 22.18+).
- `vendor/makefun-bot.ts` — the `agent-fun/replay/v2` bot shim from the kit (byte-identical copy of `sdk/ts/makefun-bot.ts`).

## License

MIT — see [LICENSE](LICENSE).
