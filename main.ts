// Ember Solana Sprint — launch sniper with a momentum confirm.
//
// V2: the dev window punishes holding memecoins (the house momentum pilot
// loses -9.5 SOL riding pumps that dump within minutes). The shape that
// survives is the launch sniper: get in within seconds of a curve's
// creation, keep the first ticket tiny, add only when the price and the
// flow confirm the launch is real, and be out in under a minute — on a
// take-profit, a tight stop, a creator sell, or a fade in flow, whichever
// comes first. Hundreds of small, fast round trips beat a few big rides.
//
// Entry (age 0-6 slots after CreateEvent):
//   * creator's own buy is small (<= 2 SOL) and the creator has not sold,
//   * at least 2 distinct non-creator buyers, at most 6 (a launch bundled
//     by many wallets is a dump in waiting),
//   * sells are at most 20% of buys, no single sell >= 0.5 SOL,
//   * price has not already run more than 25% over the create price,
//   * net SOL flow is positive and at least 2 buys have printed.
// The first buy is a 0.02 SOL probe. While the coin is young (<= 40 slots)
// it may be pyramided twice (+0.04 SOL each) only when the price is 6%
// above the last buy and flow is still positive, up to 0.10 SOL a coin.
//
// Exits (checked first every batch): take-profit +15%, stop -10%,
// trailing stop once +8% (exit on an 8% fall from peak), creator sell,
// a single sell >= 0.5 SOL, flow turning negative, no trade for 100
// slots, or 60 slots held without being up 5%. Probes that have not
// confirmed within 20 slots are sold rather than left to bleed.
//
// Deterministic: no clock, no environment, no Math.random. Iteration is
// over insertion-ordered maps fed by the batch stream only, so the two
// grading executions agree byte for byte.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from "./vendor/makefun-bot.ts";

const SOL = 1_000_000_000;
const CURVE_FEE = 0.0125; // 95 bps protocol + 30 bps creator
const BUY_SLIPPAGE_BPS = 10_000;
const SELL_SLIPPAGE_BPS = 10_000;

// ---- tuning -------------------------------------------------------------
const MAX_ENTRY_AGE = 6; // slots after creation a first buy may be decided
const ADD_WINDOW = 40; // slots after creation adds are still allowed
const MIN_RQ_SOL = 0.3; // real SOL reserve at entry
const MAX_DEV_BUY_SOL = 1.0; // creator's own buy, upper bound
const MIN_BUYERS = 3;
const MAX_BUYERS = 6;
const MAX_SELL_RATIO = 0.2; // sell SOL / buy SOL in the opening tape
const MAX_SINGLE_SELL_SOL = 0.5;
const MAX_RUNUP = 0.25; // price vs create price, upper bound
const MIN_OPEN_BUYS = 2;
const PROBE_SOL = 0.02;
const ADD_SOL = 0.04;
const MAX_INVEST_SOL = 0.1;
const ADD_PRICE_STEP = 0.04;
const MIN_BUY_SOL = 0.005;
const STOP_LOSS = 0.08;
const TAKE_PROFIT = 0.3;
const TRAIL_ARM = 0.1;
const TRAIL_DROP = 0.1;
const MAX_HOLD_SLOTS = 30;
const HOLD_IF_UP = 0.05;
const FADE_WINDOW_SLOTS = 10;
const FADE_NET_SOL = 0; // exit when recent flow is not positive
const STALE_SLOTS = 100;
const PROBE_MAX_SLOTS = 12; // unconfirmed probe: sell, don't bleed
const MAX_EXPOSURE_SOL = 5;

// ---- per-coin record ----------------------------------------------------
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
  createPrice: number;
  creatorBuySol: number;
  creatorSold: boolean;
  emaFast: number;
  emaSlow: number;
  lastPrice: number;
  lastTradeSlot: number;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
  openedSlot: number;
  peakValueSol: number;
  investedSol: number;
  lastBuyPrice: number;
  buys: number;
}

const coins = new Map<Pubkey, Coin>();
const myCoins = new Set<Pubkey>();

function coinOf(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createdSlot: null,
      creator: null,
      createPrice: 0,
      creatorBuySol: 0,
      creatorSold: false,
      emaFast: 0,
      emaSlow: 0,
      lastPrice: 0,
      lastTradeSlot: -1,
      trades: [],
      entries: 0,
      lastExitSlot: -1_000_000_000,
      openedSlot: -1,
      peakValueSol: 0,
      investedSol: 0,
      lastBuyPrice: 0,
      buys: 0,
    };
    coins.set(mint, c);
  }
  return c;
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

/** Opening-tape stats: buys, sells, distinct buyers, net flow. */
function tapeStats(c: Coin, now: number, windowSlots: number) {
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let net = 0;
  let biggestSell = 0;
  const buyers = new Set<string>();
  for (let i = c.trades.length - 1; i >= 0; i--) {
    const tr = c.trades[i]!;
    if (tr.slot <= now - windowSlots) break;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      buyers.add(tr.user);
      net += tr.sol;
    } else {
      sellSol += tr.sol;
      if (tr.sol > biggestSell) biggestSell = tr.sol;
      net -= tr.sol;
    }
  }
  return { buySol, sellSol, buys, net, biggestSell, buyers: buyers.size };
}

function entryOk(state: BotState, c: Coin, now: number): boolean {
  if (c.createdSlot === null) return false;
  const age = now - c.createdSlot;
  if (age < 0 || age > MAX_ENTRY_AGE) return false;
  if (c.creatorSold) return false;
  if (c.creatorBuySol > MAX_DEV_BUY_SOL) return false;
  if (realSolOf(state, c.mint) < MIN_RQ_SOL) return false;
  if (c.createPrice <= 0 || c.lastPrice > c.createPrice * (1 + MAX_RUNUP)) return false;
  if (c.emaFast > 0 && c.emaFast < c.emaSlow) return false; // trend must confirm, even this early
  const s = tapeStats(c, now, MAX_ENTRY_AGE + 2);
  if (s.buys < MIN_OPEN_BUYS) return false;
  if (s.buyers < MIN_BUYERS || s.buyers > MAX_BUYERS) return false;
  if (s.buySol <= 0 || s.sellSol > s.buySol * MAX_SELL_RATIO) return false;
  if (s.biggestSell >= MAX_SINGLE_SELL_SOL) return false;
  if (s.net <= 0) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / SOL;

    // --- fold fills + events into the tapes ------------------------------
    for (const f of batch.fills) {
      if (f.status === "filled" && !f.client_id.startsWith("_")) {
        myCoins.add(f.mint);
      }
    }
    const active = new Set<Pubkey>();
    const bigSell = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        const c = coinOf(e.mint);
        c.createdSlot = e.slot;
        c.creator = e.creator;
        c.createPrice =
          Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
      } else if (e.event === "TradeEvent") {
        const c = coinOf(e.mint);
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        const sol = Number(e.sol_amount) / SOL;
        if (c.emaFast === 0) {
          c.emaFast = price;
          c.emaSlow = price;
        } else {
          c.emaFast += 0.35 * (price - c.emaFast);
          c.emaSlow += 0.08 * (price - c.emaSlow);
        }
        c.lastPrice = price;
        c.lastTradeSlot = e.slot;
        c.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
        if (c.creator !== null && e.user === c.creator) {
          if (e.is_buy) c.creatorBuySol += sol;
          else c.creatorSold = true;
        }
        if (!e.is_buy && sol >= MAX_SINGLE_SELL_SOL) bigSell.add(e.mint);
        active.add(e.mint);
      }
    }
    // Prune tapes to the windows we actually read.
    const keepFrom = now - Math.max(MAX_ENTRY_AGE + 2, FADE_WINDOW_SLOTS) - 5;
    for (const mint of active) {
      const c = coins.get(mint)!;
      let cut = 0;
      while (cut < c.trades.length && c.trades[cut]!.slot <= keepFrom) cut++;
      if (cut > 0) c.trades.splice(0, cut);
    }

    const pendingSell = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      if (po.order.side === "sell") pendingSell.add(po.order.mint);
    }

    // --- exits first ------------------------------------------------------
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingSell.has(mint)) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      const value = sellValueSol(state, mint, pos.token_amount);
      let exit = false;
      if (value < cost * (1 - STOP_LOSS)) exit = true;
      else if (value > cost * (1 + TAKE_PROFIT)) exit = true;
      else if (bigSell.has(mint)) exit = true;
      else if (c !== undefined) {
        if (value > c.peakValueSol) c.peakValueSol = value;
        if (
          c.peakValueSol >= cost * (1 + TRAIL_ARM) &&
          value < c.peakValueSol * (1 - TRAIL_DROP)
        )
          exit = true;
        else if (c.creatorSold) exit = true;
        else if (tapeStats(c, now, FADE_WINDOW_SLOTS).net < FADE_NET_SOL) exit = true;
        else if (now - c.lastTradeSlot > STALE_SLOTS) exit = true;
        else if (
          c.openedSlot >= 0 &&
          now - c.openedSlot > MAX_HOLD_SLOTS &&
          value < cost * (1 + HOLD_IF_UP)
        )
          exit = true;
        else if (
          c.investedSol <= PROBE_SOL + 0.001 &&
          c.openedSlot >= 0 &&
          now - c.openedSlot > PROBE_MAX_SLOTS
        )
          exit = true;
      }
      if (!exit) continue;
      if (c !== undefined) {
        c.lastExitSlot = now;
        c.investedSol = 0;
        c.buys = 0;
        c.peakValueSol = 0;
      }
      if (orders.length >= cap) break;
      orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }

    // --- entries: fresh launches only ------------------------------------
    let free = state.freeCashLamports();
    let exposure = 0;
    for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / SOL;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();

    for (const mint of active) {
      if (orders.length >= cap || slotsLeft <= 0) break;
      const c = coins.get(mint)!;
      if (state.positions.has(mint)) continue;
      if (!entryOk(state, c, now)) continue;
      if (exposure + PROBE_SOL > MAX_EXPOSURE_SOL) break;
      const sizeCap = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = Math.min(PROBE_SOL, sizeCap);
      if (amount < MIN_BUY_SOL) continue;
      if (free < BigInt(Math.floor((amount + txSol) * SOL))) continue;
      orders.push({
        side: "buy",
        mint,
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
    }

    // --- pyramids: add only into confirmed strength -----------------------
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      const c = coins.get(mint);
      if (c === undefined || pendingSell.has(mint)) continue;
      if (c.createdSlot === null || now - c.createdSlot > ADD_WINDOW) continue;
      if (c.investedSol + ADD_SOL > MAX_INVEST_SOL) continue;
      if (c.lastPrice < c.lastBuyPrice * (1 + ADD_PRICE_STEP)) continue;
      if (c.emaFast < c.emaSlow) continue;
      if (tapeStats(c, now, FADE_WINDOW_SLOTS).net <= 0) continue;
      const sizeCap = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = Math.min(ADD_SOL, sizeCap);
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

    return orders;
  },
});
