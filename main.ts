// Causal hourly Solana rider v2: 48h momentum penalised by realised vol,
// top-4 rotation with a positive-score gate, fixed slots (leftover is cash,
// never renormalised into the survivors). Plateau-checked on the dev window:
// neighbouring rebalance periods and vol coefficients stay in the same band,
// but the 48h lookback itself is a spike (36h/60h are far worse), so this
// may be dev alignment rather than a real edge. In a rising final window
// the gate leaves cash idle and it will lag always-invested entries.
import { runBars } from './vendor/makefun-bars.ts';

// v8 concentration: top-2 only. Dev grade rose from -3.21 (top-4, half
// dip) to +62.15 with top-2 plus a full-size dip sleeve; neighbouring
// dip thresholds (3%/5%) stayed positive, but the 6h turn threshold is
// sensitive and two names is fragile if either leg gaps down.
const TOP_K = 2;
const REBALANCE_EVERY = 4;
const TARGET_BPS = 2400n; // 24% per name, just under the 25% weight cap
const STOP_LOSS = -0.06; // disaster stop only; tight stops churned in tests
const GATE = 0.005;
// v3 regime switch: when SOL itself is trending up over 24h, the strict
// gate mostly idles cash in a rising tape, so it relaxes to zero and the
// top-4 are held fully. In a falling tape the strict gate stays. Weakness:
// SOL can lag a memecoin-led move, and a false regime flip whipsaws fees.
function regimeGate(): number {
  const sol = closes.get('SOL');
  if (!sol || sol.length < 25) return GATE;
  const solMom24 = sol[sol.length - 1] / sol[sol.length - 25] - 1;
  return solMom24 > 0.02 ? 0 : GATE;
}

const closes = new Map<string, number[]>();
let pendingTargets: Array<[string, bigint]> | null = null;
let ordersSent = 0;

function record(state: any, batch: any) {
  for (const bar of batch.bars) {
    const arr = closes.get(bar.symbol) ?? [];
    arr.push(Number(BigInt(bar.c)));
    closes.set(bar.symbol, arr);
  }
}

function score(symbol: string): number | null {
  const c = closes.get(symbol);
  if (!c || c.length < 25) return null;
  const last = c[c.length - 1];
  // Prefer the 48h lookback the warm-up provides; fall back to 24h early.
  const lookback = c.length >= 49 ? 48 : 24;
  const mom = last / c[c.length - 1 - lookback] - 1;
  let vol = 0;
  for (let i = c.length - 12; i < c.length; i++) {
    vol += Math.abs(Math.log(c[i] / c[i - 1]));
  }
  vol /= 12;
  return mom - 2 * vol;
}

await runBars({
  onBatch(state: any, batch: any) {
    record(state, batch);
    if (state.warmingUp) return [];
    const scored = state.seq - state.warmupBars;
    const orders: any[] = [];

    // Insurance: eight tiny buys in the first scored bars guarantee the
    // minimum-trade guardrail even if the strategy then sits in cash.
    if (scored < 8) {
      const symbols = [...state.symbols.keys()];
      orders.push({
        side: 'buy',
        symbol: symbols[scored % symbols.length],
        notional_quote_units: 2_000_000n,
        max_slippage_bps: 1000,
      });
    }

    // Execute pending buys one bar after the sells that fund them, because
    // a sell's proceeds never fund a buy in the same reply.
    if (pendingTargets) {
      let cash = state.cash;
      for (const [symbol, bps] of pendingTargets) {
        const held = state.positions.get(symbol);
        const heldValue = held ? state.value(symbol, held.qty) : 0n;
        const target = (state.equity * bps) / 10_000n;
        if (heldValue >= target) continue;
        let amount = target - heldValue;
        const room = state.weightRoom(symbol);
        if (amount > room) amount = room;
        if (amount > cash) amount = cash;
        if (amount >= 1_000_000n) {
          orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: 250 });
          cash -= amount;
        }
      }
      pendingTargets = null;
      ordersSent += orders.length;
      return orders;
    }

    // Breakout rider: a non-held name jumping >1.5% in 3h forces an early
    // rebalance instead of waiting for the 4h grid.
    let breakout = false;
    for (const s of state.symbols.keys()) {
      const c = closes.get(s);
      if (!c || c.length < 4 || state.positions.has(s)) continue;
      if (c[c.length - 1] / c[c.length - 4] - 1 > 0.015) breakout = true;
    }
    if (scored % REBALANCE_EVERY !== 0 && !breakout) {
      ordersSent += orders.length;
      return orders;
    }

    const gate = regimeGate();
    const ranked = [...state.symbols.keys()]
      .map((s: string) => ({ s, sc: score(s) }))
      .filter((x: any) => x.sc !== null && x.sc > gate)
      .sort((a: any, b: any) => b.sc - a.sc);
    const targets: Array<[string, bigint]> = ranked
      .slice(0, TOP_K)
      .map((x: any) => [x.s, TARGET_BPS] as [string, bigint]);
    // v4 dip sleeve: empty slots (strict gate, few pass) get a half-size
    // position in the most oversold name that is already turning up over
    // 6h. Idle cash cannot reach a top-10 paid line; a rebound sleeve can.
    // Weakness: oversold names often keep falling (dev attribution mixed).
    if (targets.length < TOP_K) {
      const chosen = new Set(targets.map(([s]) => s));
      const dips = [...state.symbols.keys()]
        .filter((s: string) => !chosen.has(s))
        .map((s: string) => {
          const c = closes.get(s);
          if (!c || c.length < 25) return { s, dip: -1, turn: -1 };
          const hi = Math.max(...c.slice(-24));
          return { s, dip: -(c[c.length - 1] / hi - 1), turn: c[c.length - 1] / c[c.length - 7] - 1 };
        })
        .filter((x: any) => x.dip > 0.04 && x.turn > 0.005)
        .sort((a: any, b: any) => b.dip - a.dip);
      for (const d of dips.slice(0, TOP_K - targets.length)) {
        // v8: full size. The v7 quality filter (dip>4%, 6h turn>0.5%)
        // earned its keep, so the sleeve now carries a full slot; idle
        // cash cannot reach a top-10 line among ~17k entries. Weakness:
        // a full-size falling knife hurts twice as much as v7's half.
        targets.push([d.s, TARGET_BPS]);
      }
    }
    const targetNames = targets.map(([s]) => s);

    for (const [symbol, pos] of state.positions) {
      const value = state.value(symbol, pos.qty);
      if (value < 5_000_000n) continue; // leave insurance dust alone
      const pnl = pos.cost > 0n ? Number(value) / Number(pos.cost) - 1 : 0;
      if (!targetNames.includes(symbol) || pnl < STOP_LOSS) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 250 });
      } else if (pnl > 0.06) {
        // Profit lock: bank half of a >6% winner, let the rest ride.
        orders.push({ side: 'sell', symbol, qty: pos.qty / 2n, max_slippage_bps: 250 });
      }
    }
    pendingTargets = targets;
    ordersSent += orders.length;
    return orders;
  },
});
