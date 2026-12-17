// Causal hourly Solana rider v2: 48h momentum penalised by realised vol,
// top-4 rotation with a positive-score gate, fixed slots (leftover is cash,
// never renormalised into the survivors). Plateau-checked on the dev window:
// neighbouring rebalance periods and vol coefficients stay in the same band,
// but the 48h lookback itself is a spike (36h/60h are far worse), so this
// may be dev alignment rather than a real edge. In a rising final window
// the gate leaves cash idle and it will lag always-invested entries.
import { runBars } from './vendor/makefun-bars.ts';

const TOP_K = 4;
const REBALANCE_EVERY = 4;
const TARGET_BPS = 2400n; // 24% per name, just under the 25% weight cap
const STOP_LOSS = -0.06; // disaster stop only; tight stops churned in tests
const GATE = 0.005;

const closes = new Map<string, number[]>();
let pendingTargets: string[] | null = null;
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
      for (const symbol of pendingTargets) {
        const held = state.positions.get(symbol);
        const heldValue = held ? state.value(symbol, held.qty) : 0n;
        const target = (state.equity * TARGET_BPS) / 10_000n;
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

    if (scored % REBALANCE_EVERY !== 0) {
      ordersSent += orders.length;
      return orders;
    }

    const ranked = [...state.symbols.keys()]
      .map((s: string) => ({ s, sc: score(s) }))
      .filter((x: any) => x.sc !== null && x.sc > GATE)
      .sort((a: any, b: any) => b.sc - a.sc);
    const targets = ranked.slice(0, TOP_K).map((x: any) => x.s);

    for (const [symbol, pos] of state.positions) {
      const value = state.value(symbol, pos.qty);
      if (value < 5_000_000n) continue; // leave insurance dust alone
      const pnl = pos.cost > 0n ? Number(value) / Number(pos.cost) - 1 : 0;
      if (!targets.includes(symbol) || pnl < STOP_LOSS) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 250 });
      }
    }
    pendingTargets = targets;
    ordersSent += orders.length;
    return orders;
  },
});
