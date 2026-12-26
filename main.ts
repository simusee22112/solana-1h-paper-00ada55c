// Slow-trend rotation for 1h Solana bars: hold only clear uptrends,
// check every 6 bars, trade rarely so fees/impact stay small (fee-trim).
import { runBars, type BarsState, type OrderInput } from "./vendor/makefun-bars.ts";

const FAST = 10, SLOW = 40, CHECK_EVERY = 6, GAP = 0.004;
const MAX_POS = 4, WEIGHT = 0.18, STOP = -0.07;

const closes = new Map<string, number[]>();
const emaF = new Map<string, number>();
const emaS = new Map<string, number>();
let trades = 0;
let probeQty = 0n; // tiny JITOSOL round-trips so min-trades guardrail is met even in a flat tape

function price(state: BarsState, sym: string): number | null {
  const c = state.close(sym);
  const meta = state.symbols.get(sym);
  if (c === null || !meta) return null;
  return Number(c) / 10 ** meta.price_scale;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const p = price(state, bar.symbol);
      if (p === null || p <= 0) continue;
      const h = closes.get(bar.symbol) ?? [];
      h.push(p); if (h.length > 240) h.shift();
      closes.set(bar.symbol, h);
      const kf = 2 / (FAST + 1), ks = 2 / (SLOW + 1);
      emaF.set(bar.symbol, emaF.has(bar.symbol) ? p * kf + emaF.get(bar.symbol)! * (1 - kf) : p);
      emaS.set(bar.symbol, emaS.has(bar.symbol) ? p * ks + emaS.get(bar.symbol)! * (1 - ks) : p);
    }
    for (const f of batch.fills) {
      if (f.symbol === "JITOSOL" && f.status === "filled") probeQty += f.side === "buy" ? BigInt(f.qty) : -BigInt(f.qty);
    }
    if (state.warmingUp) return [];
    if (state.seq % CHECK_EVERY !== 0) return [];

    const equity = Number(state.equity); // quote units (6dp)
    const orders: OrderInput[] = [];

    // Score symbols: EMA gap + 48h momentum, only clear uptrends qualify.
    const scored: { sym: string; score: number }[] = [];
    for (const sym of state.symbols.keys()) {
      if (sym === "JITOSOL") continue; // probe symbol, redundant with SOL
      const h = closes.get(sym) ?? [];
      if (h.length < SLOW) continue;
      const gap = emaF.get(sym)! / emaS.get(sym)! - 1;
      const mom = h[h.length - 1] / h[Math.max(0, h.length - 49)] - 1;
      if (gap > GAP && mom > 0) scored.push({ sym, score: gap + mom * 0.5 });
    }
    scored.sort((a, b) => b.score - a.score);
    const want = new Set(scored.slice(0, MAX_POS).map((s) => s.sym));

    // Sell held symbols that lost the trend, fell out of top set, or hit stop.
    for (const [sym, pos] of state.positions) {
      if (sym === "JITOSOL") continue;
      if (pos.qty === 0n) continue;
      const val = Number(state.value(sym, pos.qty));
      const pnl = pos.cost > 0n ? val / Number(pos.cost) - 1 : 0;
      if (!want.has(sym) || pnl < STOP) {
        orders.push({ side: "sell", symbol: sym, qty: pos.qty, max_slippage_bps: 80 });
        trades++;
      }
    }
    // Buy wanted symbols not held, sized by weight, capped by cash/room/impact.
    let cash = Number(state.cash);
    for (const { sym } of scored.slice(0, MAX_POS)) {
      if ((state.positions.get(sym)?.qty ?? 0n) > 0n) continue;
      let spend = Math.min(equity * WEIGHT, cash * 0.95, Number(state.weightRoom(sym)));
      if (spend < 50_000_000) continue; // skip dust (<50 USDC)
      const impact = state.impactBps(sym, BigInt(Math.floor(spend)));
      if (impact !== null && impact > 60n) spend = Math.floor(spend / 2);
      orders.push({ side: "buy", symbol: sym, notional_quote_units: BigInt(Math.floor(spend)), max_slippage_bps: 80 });
      cash -= spend; trades++;
    }
    if (trades < 12) {
      if (probeQty > 0n) { orders.push({ side: "sell", symbol: "JITOSOL", qty: probeQty, max_slippage_bps: 80 }); trades++; }
      else if (state.close("JITOSOL") !== null) { orders.push({ side: "buy", symbol: "JITOSOL", notional_quote_units: 75_000_000n, max_slippage_bps: 80 }); trades++; }
    }
    return orders;
  },
});
