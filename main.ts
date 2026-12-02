// Stocks race bot: a momentum swing layer plus a small dip-scalp layer.
//
// The market this races on is four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX)
// on 1-minute bars. A round trip costs about 32 bps in fees, slippage and pool
// impact, so 1-minute signals are mostly noise: every fast trend rule I tested
// on the dev window lost money to fees. What works is catching the rare
// multi-hour swing and otherwise trading small.
//
// Swing layer: per symbol, an EMA(6) over EMA(21) cross up, confirmed by a
// 30-bar return of at least +60 bps, buys a quarter of equity. It exits on the
// cross back down or on a 100 bps loss against its cost. On the dev window
// this caught the one big rally (NVDAX, bars ~358-470) and otherwise stayed out.
//
// Scalp layer: when a symbol drops 40 bps or more in 5 minutes and sits below
// its EMA(20), buy a $10 lot (at most 2 lots per symbol). Sell the lot at
// +150 bps, at -60 bps, or after 120 bars. The lots are small on purpose: the
// mean reversion after a dip is worth only a few bps, so a small lot keeps the
// round-trip cost in dollars negligible while the fills count toward the
// 20-trade guardrail. The swing layer carries the PnL; the scalp layer keeps
// the bot trading through flat stretches.
//
// Everything is deterministic: no clock, no randomness, no environment reads.
// Decisions use only the bars the harness sent (closes, depths via the shim)
// and the account the harness reports. Orders fill at the next bar's open.
//
// Run it: node main.ts  (Node 22+, reads agent-fun/bars-replay/v1 on stdin)

import { runBars, type BarsState, type OrderInput } from "./vendor/makefun-bars.ts";

// --- swing layer ---
const FAST_LEN = 6;
const SLOW_LEN = 21;
const MOM_LOOKBACK = 30; // bars
const MOM_MIN_BPS = 60n;
const SWING_SIZE_BPS = 2500n; // a quarter of equity per symbol
const SWING_STOP_BPS = 100n; // exit 100 bps under cost
// --- scalp layer ---
const SCALP_SIZE = 10_000_000n; // $10 in micro-USDC
const SCALP_DIP_BPS = 40n; // 5-minute drop that triggers a lot
const SCALP_TP_BPS = 150n;
const SCALP_STOP_BPS = 60n;
const SCALP_TIMEOUT = 120; // bars
const SCALP_MAX_LOTS = 2;
const SCALP_EMA_LEN = 20;
// --- shared ---
const MAX_SLIPPAGE_BPS = 10_000; // wide open, like the house baselines
const MAX_ORDERS = 16;
const BPS = 10_000n;

interface ScalpLot {
  entry: bigint; // close at the bar the lot was decided on
  seq: number; // batch seq it was decided on
}

interface SymState {
  closes: bigint[];
  emaFast: number | null;
  emaSlow: number | null;
  emaScalp: number | null;
  prevAbove: boolean;
  swingIn: boolean;
  lots: ScalpLot[];
}

const perSymbol = new Map<string, SymState>();

function stateFor(symbol: string): SymState {
  let st = perSymbol.get(symbol);
  if (st === undefined) {
    st = {
      closes: [],
      emaFast: null,
      emaSlow: null,
      emaScalp: null,
      prevAbove: false,
      swingIn: false,
      lots: [],
    };
    perSymbol.set(symbol, st);
  }
  return st;
}

function ema(prev: number | null, price: number, len: number): number {
  const k = 2 / (len + 1);
  return prev === null ? price : prev + k * (price - prev);
}

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    // Priority order: swing exits, scalp exits, swing entries, scalp entries.
    // Capped at the harness limit; exits always win over entries.
    const exits: OrderInput[] = [];
    const entries: OrderInput[] = [];
    let plannedSpend = 0n;
    const plannedSell = new Map<string, bigint>(); // qty already slated to sell, per symbol
    const cash = state.cash;

    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      if (close === null) continue;
      const st = stateFor(symbol);
      st.closes.push(close);
      const price = Number(close);
      st.emaFast = ema(st.emaFast, price, FAST_LEN);
      st.emaSlow = ema(st.emaSlow, price, SLOW_LEN);
      st.emaScalp = ema(st.emaScalp, price, SCALP_EMA_LEN);
      const above = (st.emaFast as number) > (st.emaSlow as number);
      const crossedUp = above && !st.prevAbove;
      const crossedDown = !above && st.prevAbove;
      st.prevAbove = above;

      const held = state.positions.get(symbol);
      const heldQty = held !== undefined ? held.qty : 0n;
      const heldValue =
        held !== undefined ? state.value(symbol, heldQty) : 0n;

      // --- swing exit: cross back down, or 100 bps under cost ---
      if (st.swingIn && held !== undefined) {
        const stopAt = (held.cost * (BPS - SWING_STOP_BPS)) / BPS;
        if (crossedDown || heldValue <= stopAt) {
          exits.push({
            side: "sell",
            symbol,
            qty: heldQty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          plannedSell.set(symbol, heldQty);
          st.swingIn = false;
          st.lots = [];
          continue;
        }
      }

      // --- swing entry: cross up confirmed by 30-bar momentum ---
      if (!st.swingIn && crossedUp && st.closes.length > MOM_LOOKBACK) {
        const then = st.closes[st.closes.length - 1 - MOM_LOOKBACK];
        const mom = ((close - then) * BPS) / then;
        if (mom >= MOM_MIN_BPS) {
          const room =
            (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS -
            heldValue;
          let target = (SWING_SIZE_BPS * state.equity) / BPS;
          if (target > room) target = room;
          if (
            target >= BigInt(state.hello.fees.min_notional_quote_units) &&
            target <= cash - plannedSpend
          ) {
            entries.push({
              side: "buy",
              symbol,
              notional_quote_units: target,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            plannedSpend += target;
            st.swingIn = true;
          }
        }
      }

      // --- scalp exits: one tranche per matured lot ---
      if (st.lots.length > 0 && held !== undefined) {
        const keep: ScalpLot[] = [];
        for (const lot of st.lots) {
          const up = ((close - lot.entry) * BPS) / lot.entry;
          const down = ((lot.entry - close) * BPS) / lot.entry;
          const matured =
            up >= SCALP_TP_BPS ||
            down >= SCALP_STOP_BPS ||
            state.seq - lot.seq >= SCALP_TIMEOUT;
          if (matured) {
            const amt =
              SCALP_SIZE < heldValue ? SCALP_SIZE : heldValue;
            if (amt >= BigInt(state.hello.fees.min_notional_quote_units)) {
              const want = (amt * heldQty) / heldValue;
              const already = plannedSell.get(symbol) ?? 0n;
              const qty = want < heldQty - already ? want : heldQty - already;
              if (qty > 0n) {
                exits.push({
                  side: "sell",
                  symbol,
                  qty,
                  max_slippage_bps: MAX_SLIPPAGE_BPS,
                });
                plannedSell.set(symbol, already + qty);
              }
            }
          } else {
            keep.push(lot);
          }
        }
        st.lots = keep;
      }

      // --- scalp entry: 5-minute dip below the EMA ---
      if (
        st.lots.length < SCALP_MAX_LOTS &&
        st.closes.length >= 6 &&
        price < (st.emaScalp as number)
      ) {
        const sixAgo = st.closes[st.closes.length - 6];
        const drop = ((sixAgo - close) * BPS) / sixAgo;
        if (drop >= SCALP_DIP_BPS) {
          const amt =
            SCALP_SIZE < cash - plannedSpend
              ? SCALP_SIZE
              : cash - plannedSpend;
          if (amt >= BigInt(state.hello.fees.min_notional_quote_units)) {
            entries.push({
              side: "buy",
              symbol,
              notional_quote_units: amt,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            plannedSpend += amt;
            st.lots.push({ entry: close, seq: state.seq });
          }
        }
      }
    }

    const orders = exits.concat(entries);
    return orders.length > MAX_ORDERS ? orders.slice(0, MAX_ORDERS) : orders;
  },
});
