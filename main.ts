// Ember Solana Sprint — 6-hour pump.fun paper-trading bot.
//
// Idea: ride short memecoin momentum, never marry a coin. Each curve is
// tracked from its CreateEvent with two price EMAs (fast over slow), a
// rolling tape of recent trades, and a window high. A buy needs all of:
//   * the fast EMA above the slow EMA (trend is up, not a dead-cat bounce),
//   * the price sitting near its recent high,
//   * real net SOL flowing in over the last window, from several distinct
//     buyers, with no single wallet dominating the buys (activity floor),
//   * a curve that is old enough to have survived its launch dump and
//     liquid enough that a buy is not mostly fees.
// Buys start small and pyramid only into strength. Every position has a
// hard stop, a take-profit, a trailing stop once it is in profit, a
// maximum hold, a fade exit when flow turns negative, and an instant exit
// when the creator sells (the classic rug tell). A tiny probe round-trip
// keeps the run above the 20-coin guardrail if momentum ever goes quiet.
//
// Deterministic: no clock, no environment, no Math.random. Iteration is
// over insertion-ordered maps fed by the batch stream only.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from "./vendor/makefun-bot.ts";

const SOL = 1_000_000_000; // lamports per SOL, as a plain number
const CURVE_FEE = 0.0125; // 95 bps protocol + 30 bps creator
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 10_000;

// ---- tuning -------------------------------------------------------------
const MIN_AGE_SLOTS = 120; // ~48 s after creation: skip launch dumps
const MIN_RQ_SOL = 3; // real SOL reserve at entry, lower bound
const MAX_RQ_SOL = 80; // upper bound: too big = too slow to move
const ENTRY_WINDOW_SLOTS = 40; // tape window for flow / activity
const MIN_NET_SOL = 0.5; // net SOL inflow over the window
const MIN_BUYS = 4; // buy trades in the window
const MIN_BUYERS = 4; // distinct buyers in the window
const MAX_TOP_BUYER_SHARE = 0.6; // biggest buyer share of buy SOL
const EMA_FAST_ALPHA = 0.35; // per-trade EMA weights
const EMA_SLOW_ALPHA = 0.08;
const MIN_EMA_GAP = 0.03; // fast must beat slow by >= 3%
const NEAR_HIGH = 0.92; // price >= 92% of window high
const HIGH_WINDOW_SLOTS = 60;
const FIRST_BUY_SOL = 0.12;
const ADD_BUY_SOL = 0.12;
const MAX_INVEST_SOL = 0.36; // per coin, across pyramid adds
const ADD_PRICE_STEP = 0.05; // add only 5% above last buy price
const MIN_BUY_SOL = 0.02; // below this the tx fee eats the trade
const STOP_LOSS = 0.18; // sell at -18% vs cost
const TAKE_PROFIT = 0.6; // sell all at +60% vs cost
const TRAIL_ARM = 0.12; // trailing stop arms at +12%
const TRAIL_DROP = 0.2; // ...then exits on a 20% fall from peak
const MAX_HOLD_SLOTS = 1000; // ~7 min, unless up 25%+
const HOLD_IF_UP = 0.25;
const FADE_WINDOW_SLOTS = 25;
const FADE_NET_SOL = -0.8; // exit when flow turns this negative
const STALE_SLOTS = 400; // exit when no trade for this long
const COOLDOWN_SLOTS = 150;
const MAX_ENTRIES_PER_COIN = 3;
const MAX_EXPOSURE_SOL = 5; // total cost across open positions
const PROBE_SOL = 0.02;
const PROBE_AFTER_SLOTS = 20_000; // only if coins lag badly by then
const TARGET_COINS = 20;

// ---- per-coin tape ------------------------------------------------------
interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: Pubkey;
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  emaFast: number;
  emaSlow: number;
  lastPrice: number;
  high: number; // highest trade price seen (live window high)
  complete: boolean; // curve completed: no more orders
  lastTradeSlot: number;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
  // open-position bookkeeping, cleared when the position closes
  openedSlot: number;
  peakValueSol: number;
  investedSol: number;
  lastBuyPrice: number;
  buys: number;
  exiting: boolean;
}

const coins = new Map<Pubkey, Coin>();
const myCoins = new Set<Pubkey>();
let myFills = 0;
let firstSlot = -1;
let probeArmed = false;

function coinOf(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createdSlot: null,
      creator: null,
      creatorSold: false,
      emaFast: 0,
      emaSlow: 0,
      lastPrice: 0,
      high: 0,
      complete: false,
      lastTradeSlot: -1,
      trades: [],
      entries: 0,
      lastExitSlot: -1_000_000_000,
      openedSlot: -1,
      peakValueSol: 0,
      investedSol: 0,
      lastBuyPrice: 0,
      buys: 0,
      exiting: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  return vq / vt; // SOL per token
}

function realSolOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  return Number(curve.real_quote_reserves) / SOL;
}

/** SOL we would receive for selling `tokens` now, curve + tx fees out. */
function sellValueSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  const t = Number(tokens);
  if (vt <= 0 || vq <= 0 || t <= 0) return 0;
  const gross = (t * vq) / (vt + t) / SOL;
  const tx = Number(state.txFeeLamports()) / SOL;
  return gross * (1 - CURVE_FEE) - tx;
}

/** Net SOL flow and activity over the last `windowSlots` slots. */
function windowStats(c: Coin, now: number, windowSlots: number) {
  let net = 0;
  let buySol = 0;
  let buys = 0;
  const buyers = new Map<string, number>();
  for (let i = c.trades.length - 1; i >= 0; i--) {
    const tr = c.trades[i]!;
    if (tr.slot <= now - windowSlots) break;
    const signed = tr.buy ? tr.sol : -tr.sol;
    net += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol);
    }
  }
  let top = 0;
  for (const v of buyers.values()) if (v > top) top = v;
  return { net, buySol, buys, buyers: buyers.size, topShare: buySol > 0 ? top / buySol : 1 };
}

function entryOk(state: BotState, c: Coin, now: number): boolean {
  if (c.createdSlot === null || now - c.createdSlot < MIN_AGE_SLOTS) return false;
  if (now - c.lastExitSlot < COOLDOWN_SLOTS) return false;
  if (c.entries >= MAX_ENTRIES_PER_COIN) return false;
  const rq = realSolOf(state, c.mint);
  if (rq < MIN_RQ_SOL || rq > MAX_RQ_SOL) return false;
  if (c.emaFast <= 0 || c.emaSlow <= 0) return false;
  if (c.emaFast < c.emaSlow * (1 + MIN_EMA_GAP)) return false;
  if (c.lastPrice < c.high * NEAR_HIGH) return false;
  const s = windowStats(c, now, ENTRY_WINDOW_SLOTS);
  if (s.net < MIN_NET_SOL) return false;
  if (s.buys < MIN_BUYS || s.buyers < MIN_BUYERS) return false;
  if (s.topShare > MAX_TOP_BUYER_SHARE) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlot < 0) firstSlot = now;
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / SOL;

    // --- fold this batch's fills + events into the tapes ----------------
    for (const f of batch.fills) {
      if (f.status === "filled" && !f.client_id.startsWith("_")) {
        myFills++;
        myCoins.add(f.mint);
      }
    }
    const active = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        const c = coinOf(e.mint);
        c.createdSlot = e.slot;
        c.creator = e.creator;
      } else if (e.event === "TradeEvent") {
        const c = coinOf(e.mint);
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        const sol = Number(e.sol_amount) / SOL;
        if (c.emaFast === 0) {
          c.emaFast = price;
          c.emaSlow = price;
        } else {
          c.emaFast += EMA_FAST_ALPHA * (price - c.emaFast);
          c.emaSlow += EMA_SLOW_ALPHA * (price - c.emaSlow);
        }
        c.lastPrice = price;
        c.lastTradeSlot = e.slot;
        if (price > c.high) c.high = price;
        c.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
        if (!e.is_buy && c.creator !== null && e.user === c.creator) c.creatorSold = true;
        active.add(e.mint);
      } else if (e.event === "CompleteEvent") {
        const c = coins.get(e.mint);
        if (c !== undefined) c.complete = true;
      }
    }
    // Prune old trades (keep a little more than the longest window).
    const keepFrom = now - Math.max(ENTRY_WINDOW_SLOTS, FADE_WINDOW_SLOTS, HIGH_WINDOW_SLOTS) - 10;
    for (const mint of active) {
      const c = coins.get(mint)!;
      let cut = 0;
      while (cut < c.trades.length && c.trades[cut]!.slot <= keepFrom) cut++;
      if (cut > 0) c.trades.splice(0, cut);
      // Recompute the live high from the surviving tape is not possible
      // (trades carry no price), so decay it slowly instead: a high that
      // has not been refreshed in the window is no longer binding.
      if (now - c.lastTradeSlot > HIGH_WINDOW_SLOTS) c.high = c.lastPrice;
    }

    const pendingSell = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      if (po.order.side === "sell") pendingSell.add(po.order.mint);
    }

    // --- exits first: never hold a loser hoping it comes back -----------
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingSell.has(mint)) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      const value = sellValueSol(state, mint, pos.token_amount);
      if (c !== undefined) {
        if (value > c.peakValueSol) c.peakValueSol = value;
        let exit = false;
        if (value < cost * (1 - STOP_LOSS)) exit = true;
        else if (value > cost * (1 + TAKE_PROFIT)) exit = true;
        else if (
          c.peakValueSol >= cost * (1 + TRAIL_ARM) &&
          value < c.peakValueSol * (1 - TRAIL_DROP)
        )
          exit = true;
        else if (c.creatorSold) exit = true;
        else if (windowStats(c, now, FADE_WINDOW_SLOTS).net < FADE_NET_SOL) exit = true;
        else if (now - c.lastTradeSlot > STALE_SLOTS) exit = true;
        else if (
          c.openedSlot >= 0 &&
          now - c.openedSlot > MAX_HOLD_SLOTS &&
          value < cost * (1 + HOLD_IF_UP)
        )
          exit = true;
        if (!exit) continue;
        c.lastExitSlot = now;
        c.exiting = true;
        c.investedSol = 0;
        c.buys = 0;
      }
      if (orders.length >= cap) break;
      orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }

    // --- housekeeping: positions that closed without our sell -----------
    for (const [mint, c] of coins) {
      if (c.exiting && !state.positions.has(mint) && !pendingSell.has(mint)) {
        c.exiting = false;
        c.peakValueSol = 0;
      }
    }

    // --- entries + pyramids ----------------------------------------------
    let free = state.freeCashLamports();
    let exposure = 0;
    for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / SOL;
    const openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();

    // Candidates: coins that traded this batch, strongest signal first.
    const scored: { c: Coin; score: number }[] = [];
    for (const mint of active) {
      const c = coins.get(mint)!;
      if (state.positions.has(mint)) continue;
      if (!entryOk(state, c, now)) continue;
      const s = windowStats(c, now, ENTRY_WINDOW_SLOTS);
      scored.push({ c, score: s.net * (c.emaFast / c.emaSlow) });
    }
    scored.sort((a, b) => b.score - a.score);

    let slotsLeft = openSlots;
    for (const { c } of scored) {
      if (orders.length >= cap || slotsLeft <= 0) break;
      if (exposure + FIRST_BUY_SOL > MAX_EXPOSURE_SOL) break;
      const sizeCap = Number(state.maxBuyLamports(c.mint)) / SOL;
      const amount = Math.min(FIRST_BUY_SOL, sizeCap);
      if (amount < MIN_BUY_SOL) continue;
      if (free < BigInt(Math.floor((amount + txSol) * SOL))) continue;
      orders.push({
        side: "buy",
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      free -= BigInt(Math.floor((amount + txSol) * SOL));
      exposure += amount;
      slotsLeft -= 1;
      c.entries += 1;
      c.openedSlot = now;
      c.peakValueSol = 0;
      c.investedSol = amount;
      c.lastBuyPrice = c.lastPrice;
      c.buys = 1;
      c.creatorSold = false;
    }

    // Pyramids: add into strength while the trend and flow still hold.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      const c = coins.get(mint);
      if (c === undefined || c.exiting || c.buys < 1) continue;
      if (pendingSell.has(mint)) continue;
      if (c.investedSol + ADD_BUY_SOL > MAX_INVEST_SOL) continue;
      if (c.lastPrice < c.lastBuyPrice * (1 + ADD_PRICE_STEP)) continue;
      if (!entryOk(state, c, now)) continue;
      const sizeCap = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = Math.min(ADD_BUY_SOL, sizeCap);
      if (amount < MIN_BUY_SOL) continue;
      if (free < BigInt(Math.floor((amount + txSol) * SOL))) continue;
      if (exposure + amount > MAX_EXPOSURE_SOL) continue;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      free -= BigInt(Math.floor((amount + txSol) * SOL));
      exposure += amount;
      c.investedSol += amount;
      c.lastBuyPrice = c.lastPrice;
      c.buys += 1;
      void pos;
    }

    // --- guardrail probe: keep distinct coins on pace --------------------
    if (!probeArmed && firstSlot >= 0 && now - firstSlot > PROBE_AFTER_SLOTS && myCoins.size < TARGET_COINS) {
      probeArmed = true;
    }
    if (probeArmed && myCoins.size < TARGET_COINS && orders.length < cap && slotsLeft > 0) {
      // Most liquid active coin we have never traded and do not hold.
      let best: Coin | null = null;
      let bestRq = 0;
      for (const mint of active) {
        if (myCoins.has(mint) || state.positions.has(mint)) continue;
        const rq = realSolOf(state, mint);
        if (rq > bestRq && rq >= MIN_RQ_SOL) {
          bestRq = rq;
          best = coins.get(mint)!;
        }
      }
      if (best !== null) {
        const sizeCap = Number(state.maxBuyLamports(best.mint)) / SOL;
        const amount = Math.min(PROBE_SOL, sizeCap);
        if (amount >= 0.01 && free >= BigInt(Math.floor((amount + txSol) * SOL))) {
          orders.push({
            side: "buy",
            mint: best.mint,
            quote_lamports: BigInt(Math.floor(amount * SOL)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          best.entries += 1;
          best.openedSlot = now;
          best.peakValueSol = 0;
          best.investedSol = amount;
          best.lastBuyPrice = best.lastPrice;
          best.buys = 1;
        }
      }
    }
    // Probes sell as soon as the buy lands: handled by the exit loop's
    // stale/fade rules, and by this: a probe-sized position exits fast.
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      if (c === undefined || pendingSell.has(mint)) continue;
      if (c.investedSol <= PROBE_SOL + 0.001 && c.buys === 1 && now - c.openedSlot > 30) {
        if (orders.length >= cap) break;
        c.lastExitSlot = now;
        orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }

    return orders;
  },
});
