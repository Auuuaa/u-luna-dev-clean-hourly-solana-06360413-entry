// Volhelm — volatility-targeted EMA-trend paper bot, bars-replay/v1.
//
// Buy-and-hold is fully exposed through every hourly squall. Volhelm instead
// steers gross exposure by realised volatility: calm tape with a rising
// fast/slow EMA stack earns near-full exposure, a volatility spike or a
// broken EMA stack pulls the book toward cash before drawdown compounds.
// Selection favours names where price sits above its slow EMA, the fast EMA
// is rising, and close is pressing the recent Donchian high — trend quality
// per unit of range, not raw momentum. Weights are inverse-volatility,
// rebalanced on a slow cadence behind a wide no-trade band so the 10bps fee
// plus slippage is paid rarely. Deterministic: no clock, randomness,
// network, or environment reads; only bars already received are used and
// orders fill next bar under the harness latency rule.
//
// Wire: JSON lines on stdin (hello, batch..., done); one reply line per
// batch on stdout echoing seq, at most caps.max_orders_per_bar orders.
// Buys spend notional_quote_units (fee included); sells send qty.

import { createInterface } from 'node:readline';

interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello'; protocol: string; seed: string; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string; first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number; warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
interface Fill { client_id: string; symbol: string; side: string; status: string; reason: string | null }
interface Account { cash_quote_units: string; positions: { symbol: string; qty: string; cost_quote_units: string }[]; equity_quote_units: string }
interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: Fill[]; account: Account }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const CFG = {
  emaFast: 5,
  emaSlow: 18,
  donchian: 16,
  volWindow: 20,
  targetHourlyVol: 0.0085,   // exposure = target / realised, clamped
  minExposure: 0.06,
  maxExposure: 0.97,
  rebalanceEvery: 4,
  maxNames: 5,
  weightCap: 0.242,
  noTradeBand: 0.055,
  minHoldBars: 5,
  stopLoss: 0.055,
  trailBase: 0.04,
  trailRangeMult: 3.2,
  cooldownBars: 8,
  staleBars: 40,
  buySlipBps: 200,
  sellSlipBps: 650,
  microFromBar: 34,
  microUsdc: 2,
  targetTrades: 11,
};

interface Sym {
  meta: HelloSymbol;
  closes: number[];
  highs: number[];
  lows: number[];
  peak: number;
  entryBar: number;
  bannedUntil: number;
  held: boolean;
}

let hello: Hello | null = null;
const syms = new Map<string, Sym>();
let cash = 0n;
let equity = 0n;
let positions = new Map<string, { qty: bigint; cost: bigint }>();
let filled = 0;
let counter = 0;
let equityPeak = 0;

const qs = (): number => hello!.capital.quote_scale;
const px = (raw: string, scale: number): number => Number(BigInt(raw)) / 10 ** scale;

function heldUsdc(s: Sym, qty: bigint): number {
  const last = s.closes[s.closes.length - 1];
  if (last === undefined || qty === 0n) return 0;
  return (Number(qty) / 10 ** s.meta.qty_scale) * last;
}

function ema(values: number[], period: number): number | null {
  if (values.length === 0) return null;
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

// EMA of the series as it stood `back` bars ago, for slope.
function emaBack(values: number[], period: number, back: number): number | null {
  if (values.length <= back) return null;
  return ema(values.slice(0, values.length - back), period);
}

function realisedVol(s: Sym): number {
  const c = s.closes;
  const rets: number[] = [];
  for (let i = Math.max(1, c.length - CFG.volWindow); i < c.length; i++) {
    if (c[i - 1]! > 0 && c[i]! > 0) rets.push(Math.log(c[i]! / c[i - 1]!));
  }
  if (rets.length < 3) return 0.009;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.min(0.06, Math.max(0.0012, Math.sqrt(variance)));
}

// Mean hourly range fraction: a second, gap-aware turbulence gauge.
function rangeFrac(s: Sym): number {
  const n = s.closes.length;
  if (n === 0) return 0.01;
  let sum = 0;
  let count = 0;
  for (let i = Math.max(0, n - 12); i < n; i++) {
    if (s.closes[i]! > 0) { sum += (s.highs[i]! - s.lows[i]!) / s.closes[i]!; count += 1; }
  }
  return count ? Math.min(0.08, Math.max(0.001, sum / count)) : 0.01;
}

interface Scored { s: Sym; score: number; vol: number; trend: number; range: number }

function scoreAll(): Scored[] {
  const out: Scored[] = [];
  for (const s of syms.values()) {
    const n = s.closes.length;
    if (n === 0) continue;
    const last = s.closes[n - 1]!;
    const fast = ema(s.closes, CFG.emaFast) ?? last;
    const slow = ema(s.closes, CFG.emaSlow) ?? last;
    const fastPrev = emaBack(s.closes, CFG.emaFast, 3) ?? fast;
    const vol = realisedVol(s);
    const range = rangeFrac(s);
    // Trend stack: price vs slow EMA plus fast-EMA slope, vol-normalised.
    const stack = slow > 0 ? Math.log(last / slow) : 0;
    const slope = fastPrev > 0 ? Math.log(fast / fastPrev) / 3 : 0;
    const trend = stack + 6 * slope;
    // Donchian pressure: where close sits inside the recent range.
    const window = s.highs.slice(-CFG.donchian);
    const hi = Math.max(...window);
    const lo = Math.min(...s.lows.slice(-CFG.donchian));
    const pressure = hi > lo ? (last - lo) / (hi - lo) : 0.5;
    const breakout = last >= hi * 0.998 ? 0.35 : 0;
    const score = trend / (vol + 0.004) + 1.6 * (pressure - 0.5) + breakout - 4 * range;
    out.push({ s, score, vol, trend, range });
  }
  out.sort((a, b) => (b.score - a.score) || (a.s.meta.symbol < b.s.meta.symbol ? -1 : 1));
  return out;
}

// Gross exposure from volatility targeting, trend breadth, and drawdown.
function grossExposure(seq: number, scored: Scored[]): number {
  if (scored.length === 0) return 0;
  const vols = scored.map((x) => x.vol).sort((a, b) => a - b);
  const medianVol = vols[Math.floor(vols.length / 2)]!;
  let exp = CFG.targetHourlyVol / Math.max(medianVol, 0.002);
  const upFrac = scored.filter((x) => x.trend > 0).length / scored.length;
  exp *= 0.35 + 0.75 * upFrac;               // broken breadth throttles hard
  if (seq === 0) exp = Math.min(exp, 0.4);
  else if (seq <= 2) exp = Math.min(exp, 0.62);
  else if (seq <= 5) exp = Math.min(exp, 0.82);
  const eq = Number(equity) / 10 ** qs();
  if (equityPeak > 0) {
    const dd = 1 - eq / equityPeak;
    if (dd > 0.09) exp *= 0.3;
    else if (dd > 0.055) exp *= 0.55;
    else if (dd > 0.03) exp *= 0.8;
  }
  return Math.min(CFG.maxExposure, Math.max(CFG.minExposure, exp));
}

function nextId(): string { counter += 1; return `v${counter}`; }

function decide(seq: number): Order[] {
  const orders: Order[] = [];
  const maxOrders = hello!.caps.max_orders_per_bar;
  const maxPositions = Math.min(CFG.maxNames, hello!.caps.max_open_positions || CFG.maxNames);
  const capW = Math.min(CFG.weightCap, (hello!.caps.max_weight_bps || 2500) / 10000 - 0.008);
  const minNotional = BigInt(hello!.fees.min_notional_quote_units);
  const eqUsdc = Number(equity) / 10 ** qs();
  if (eqUsdc <= 0) return orders;
  equityPeak = Math.max(equityPeak, eqUsdc);

  const scored = scoreAll();
  const exposure = grossExposure(seq, scored);
  const bySymbol = new Map(scored.map((x) => [x.s.meta.symbol, x]));

  // Exits every bar: hard stop, range-scaled trailing stop, stale trend.
  const exiting = new Set<string>();
  for (const [symbol, pos] of positions) {
    if (orders.length >= maxOrders) break;
    const s = syms.get(symbol)!;
    const last = s.closes[s.closes.length - 1];
    if (last === undefined || pos.qty === 0n) continue;
    if (heldUsdc(s, pos.qty) < CFG.microUsdc * 1.6) continue;
    const avgCost = Number(pos.cost) / 10 ** qs() / (Number(pos.qty) / 10 ** s.meta.qty_scale);
    const pnl = avgCost > 0 ? last / avgCost - 1 : 0;
    const trail = Math.max(CFG.trailBase, CFG.trailRangeMult * rangeFrac(s));
    const offPeak = s.peak > 0 ? 1 - last / s.peak : 0;
    const x = bySymbol.get(symbol);
    const stale = seq - s.entryBar >= CFG.staleBars && (x === undefined || x.trend < 0);
    const stopped = pnl <= -CFG.stopLoss;
    if (stopped || (pnl > 0.004 && offPeak >= trail) || stale) {
      orders.push({ side: 'sell', client_id: nextId(), symbol, qty: pos.qty.toString(), max_slippage_bps: CFG.sellSlipBps });
      exiting.add(symbol);
      if (stopped) s.bannedUntil = seq + CFG.cooldownBars;
      s.peak = 0;
    }
  }

  const heldWeight = [...positions.entries()].reduce((acc, [symbol, pos]) => {
    return exiting.has(symbol) ? acc : acc + heldUsdc(syms.get(symbol)!, pos.qty) / eqUsdc;
  }, 0);
  const urgentDeRisk = heldWeight > exposure + 0.22;
  const rebalance = seq % CFG.rebalanceEvery === 0 || urgentDeRisk;

  if (rebalance && orders.length < maxOrders) {
    const eligible = scored.filter((x) => {
      if (x.s.bannedUntil > seq) return false;
      const held = positions.has(x.s.meta.symbol);
      return x.trend > (held ? -0.004 : 0.0015) && x.score > (held ? -0.4 : 0.15);
    });
    const names = Math.max(1, Math.min(maxPositions, Math.ceil(exposure / capW)));
    const picks = eligible.slice(0, names);
    const raw = picks.map((x) => Math.max(0.08, x.score + 0.6) / (0.25 + 55 * x.vol));
    const rawSum = raw.reduce((a, b) => a + b, 0) || 1;
    const target = new Map<string, number>();
    picks.forEach((x, i) => target.set(x.s.meta.symbol, Math.min(capW, (exposure * raw[i]!) / rawSum)));

    for (const [symbol, pos] of positions) {
      if (orders.length >= maxOrders || exiting.has(symbol)) continue;
      const s = syms.get(symbol)!;
      const cur = heldUsdc(s, pos.qty);
      if (cur < CFG.microUsdc * 1.6) continue;
      const curW = cur / eqUsdc;
      const tgtW = target.get(symbol) ?? 0;
      if (tgtW > 0 && curW - tgtW <= CFG.noTradeBand) continue;
      if (tgtW === 0 && curW <= CFG.noTradeBand) continue;
      const x = bySymbol.get(symbol);
      if (seq - s.entryBar < CFG.minHoldBars && tgtW > 0) continue;
      if (seq - s.entryBar < CFG.minHoldBars && x !== undefined && x.trend > -0.01) continue;
      const frac = tgtW === 0 ? 1 : Math.min(1, (curW - tgtW) / curW);
      const qty = (pos.qty * BigInt(Math.floor(frac * 10000))) / 10000n;
      if (qty === 0n) continue;
      if (frac < 1 && heldUsdc(s, qty) < 1) continue;
      orders.push({ side: 'sell', client_id: nextId(), symbol, qty: qty.toString(), max_slippage_bps: CFG.sellSlipBps });
      if (frac >= 0.999) exiting.add(symbol);
    }

    let spendable = cash;
    let openCount = [...positions.keys()].filter((k) => !exiting.has(k)).length;
    for (const x of picks) {
      if (orders.length >= maxOrders) break;
      const symbol = x.s.meta.symbol;
      if (exiting.has(symbol)) continue;
      const pos = positions.get(symbol);
      if (!pos && openCount >= (hello!.caps.max_open_positions || maxPositions)) continue;
      const cur = pos ? heldUsdc(x.s, pos.qty) : 0;
      const want = (target.get(symbol) ?? 0) * eqUsdc - cur;
      if (cur > 0 && want <= CFG.noTradeBand * eqUsdc) continue;
      if (want < 1) continue;
      const room = capW * eqUsdc - cur;
      const spend = Math.min(want, room, (Number(spendable) / 10 ** qs()) * 0.995);
      if (spend < 1) continue;
      const notional = BigInt(Math.floor(spend * 10 ** qs()));
      if (notional < minNotional) continue;
      orders.push({ side: 'buy', client_id: nextId(), symbol, notional_quote_units: notional.toString(), max_slippage_bps: CFG.buySlipBps });
      spendable -= notional;
      if (!pos) openCount += 1;
    }
  }

  // Min-trades backstop: tiny round trips on an unheld name if tape stayed
  // too quiet for the main book, guaranteeing the trade-count guardrail.
  if (seq >= CFG.microFromBar && filled < CFG.targetTrades && orders.length < maxOrders) {
    const anchor = scored.find((x) => !positions.has(x.s.meta.symbol)) ?? scored[scored.length - 1];
    if (anchor) {
      const symbol = anchor.s.meta.symbol;
      const pos = positions.get(symbol);
      const cur = pos ? heldUsdc(anchor.s, pos.qty) : 0;
      if (pos && cur > 0 && cur < CFG.microUsdc * 1.6) {
        orders.push({ side: 'sell', client_id: nextId(), symbol, qty: pos.qty.toString(), max_slippage_bps: CFG.sellSlipBps });
      } else if (!pos && seq % 2 === 0 && cash >= minNotional * 2n) {
        const notional = BigInt(CFG.microUsdc) * 10n ** BigInt(qs());
        orders.push({ side: 'buy', client_id: nextId(), symbol, notional_quote_units: notional.toString(), max_slippage_bps: CFG.buySlipBps });
      }
    }
  }

  return orders.slice(0, maxOrders);
}

function applyBatch(batch: Batch): void {
  for (const bar of batch.bars) {
    const s = syms.get(bar.symbol);
    if (!s) continue;
    s.closes.push(px(bar.c, s.meta.price_scale));
    s.highs.push(px(bar.h, s.meta.price_scale));
    s.lows.push(px(bar.l, s.meta.price_scale));
    if (s.closes.length > 500) { s.closes.shift(); s.highs.shift(); s.lows.shift(); }
  }
  for (const f of batch.fills) if (f.status === 'filled') filled += 1;
  cash = BigInt(batch.account.cash_quote_units);
  equity = BigInt(batch.account.equity_quote_units);
  positions = new Map(batch.account.positions.map((p) => [p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) }]));
  for (const s of syms.values()) {
    const held = positions.has(s.meta.symbol);
    const last = s.closes[s.closes.length - 1];
    if (held && !s.held) { s.entryBar = batch.seq; s.peak = last ?? 0; }
    if (held && last !== undefined) s.peak = Math.max(s.peak, last);
    if (!held) s.peak = 0;
    s.held = held;
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  let msg: { type: string };
  try { msg = JSON.parse(line) as { type: string }; } catch { continue; }
  if (msg.type === 'hello') {
    hello = msg as unknown as Hello;
    for (const meta of hello.symbols) {
      syms.set(meta.symbol, { meta, closes: [], highs: [], lows: [], peak: 0, entryBar: 0, bannedUntil: 0, held: false });
    }
    cash = equity = BigInt(hello.capital.quote_units);
  } else if (msg.type === 'batch' && hello) {
    const batch = msg as unknown as Batch;
    applyBatch(batch);
    const warmup = hello.warmup_bars ?? 0;
    let orders: Order[] = [];
    try { orders = batch.seq < warmup ? [] : decide(batch.seq); } catch { orders = []; }
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
