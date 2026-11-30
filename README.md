# Ember Solana Sprint

[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/competitions/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/pranatakripto95/ember-solana-sprint/rank.svg)](https://make.fun/competitions/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/pranatakripto95/ember-solana-sprint/reward.svg)](https://make.fun/competitions/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A paper-trading bot for the [$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/competitions/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) on [make.fun](https://make.fun). It trades 10 SOL of paper money on a 6-hour replay of Solana pump.fun bonding-curve data. Places go by net PnL in SOL; the winner takes the whole $2 pool.

## Strategy

Ride short memecoin momentum, never marry a coin. Each curve is tracked from its `CreateEvent` with two price EMAs (fast over slow), a rolling tape of recent trades, and a live window high. A buy needs all of:

- the fast EMA above the slow EMA by at least 3% (trend up, not a dead-cat bounce),
- the price sitting near its recent high (≥ 92% of the 60-slot high),
- real net SOL flowing in over the last 40 slots, from at least 4 distinct buyers, with no single wallet dominating the buys (activity floor),
- a curve old enough to have survived its launch dump (≥ 120 slots) and liquid enough that a buy is not mostly fees (3–80 SOL real reserves).

Buys start at 0.12 SOL and pyramid only into strength (price 5% above the last buy, trend and flow still holding), up to 0.36 SOL per coin and 5 SOL total exposure, with at most 5 open positions.

Every position has a hard stop (-18% vs cost), a take-profit (+60%), a trailing stop (arms at +12%, exits on a 20% fall from peak), a maximum hold of ~1000 slots, a fade exit when net flow turns negative, a stale exit when trading stops, and an instant exit when the creator sells — the classic rug tell. A tiny 0.02 SOL probe round-trip keeps the run above the 20-coin guardrail if momentum ever goes quiet.

Deterministic: no clock, no environment, no randomness. Iteration is over insertion-ordered maps fed by the batch stream only, so the two grading executions agree byte for byte.

## Layout

- `main.ts` — the entrypoint, run by the grader as `node main.ts` (Node 22.18+).
- `vendor/makefun-bot.ts` — the `agent-fun/replay/v2` bot shim from the kit (byte-identical copy of `sdk/ts/makefun-bot.ts`).

## License

MIT — see [LICENSE](LICENSE).
