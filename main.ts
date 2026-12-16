// Polar Night SOL hourly bot: vol-normalised momentum rotation with a cash gate.
// Protocol: agent-fun/bars-replay/v1. Reads hello / batch lines, replies with
// orders for each batch. Deterministic: no clock, no randomness, no network.
import { createInterface } from 'node:readline';

type SymInfo = { symbol: string; price_scale: number; qty_scale: number };
type Bar = { symbol: string; c: string };
type Pos = { symbol: string; qty: string; cost_quote_units: string };
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const SLIP_BPS = 500; // bound on close->fill move; modelled slippage itself is tiny
const SLOT = 0.24; // target weight per chosen symbol, under the 25% cap
const TOP_K = 4;
const SCORE_GATE = 0.05; // only hold symbols whose trend score clears this
const FIRST_DECISION = 5; // seq of first rebalance (6 hourly bars of history)
const REBAL_EVERY = 12; // then every 12 bars
const STOP_LOSS = 0.93; // exit a position worth < 93% of its cost

const info = new Map<string, SymInfo>();
const closes = new Map<string, number[]>();
let quoteScale = 6;
let target = new Map<string, number>(); // symbol -> target weight
let orderSeq = 0;
let filledTrades = 0;
let warmupBars = 0;
let lastDecisionT = -100;
let nowT = 0;

function priceOf(symbol: string): number {
  const hist = closes.get(symbol);
  return hist && hist.length ? hist[hist.length - 1]! : 0;
}

function positionValue(pos: Pos): number {
  const meta = info.get(pos.symbol);
  if (!meta) return 0;
  const qty = Number(BigInt(pos.qty)) / 10 ** meta.qty_scale;
  return qty * priceOf(pos.symbol); // USDC
}

// Trend score: log returns over 6/12/24 bars, each divided by the realised
// volatility over that horizon, longer horizons weighted more.
function trendScore(symbol: string): number {
  const hist = closes.get(symbol) ?? [];
  const horizons: Array<[number, number]> = [[6, 1], [12, 2], [24, 3]];
  let sum = 0;
  let weight = 0;
  for (const [look, w] of horizons) {
    if (hist.length <= look) continue;
    const ret = Math.log(hist[hist.length - 1]! / hist[hist.length - 1 - look]!);
    const rets: number[] = [];
    for (let i = Math.max(1, hist.length - 24); i < hist.length; i++) {
      rets.push(Math.log(hist[i]! / hist[i - 1]!));
    }
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
    const denom = Math.max(sd * Math.sqrt(look), 1e-6);
    sum += w * (ret / denom);
    weight += w;
  }
  return weight ? sum / weight : 0;
}

function decide(): void {
  lastDecisionT = nowT;
  const scored = [...info.keys()]
    .map((symbol) => ({ symbol, score: trendScore(symbol) }))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  // Hysteresis: an incumbent that still trends up gets a score bonus, so a
  // challenger must be clearly stronger before we pay fees to rotate.
  const ranked = scored
    .map((s) => ({ ...s, adj: s.score + (target.has(s.symbol) && (target.get(s.symbol) ?? 0) >= SLOT ? 0.35 : 0) }))
    .sort((a, b) => b.adj - a.adj || (a.symbol < b.symbol ? -1 : 1));
  const chosen = ranked.slice(0, TOP_K).filter((s) => s.score > SCORE_GATE);
  target = new Map();
  if (chosen.length === 0) {
    // Nothing trends up: stay mostly in cash (that alone beats buy-and-hold in
    // a falling window) but keep a small probe in the two least-weak symbols
    // so the entry still makes trades and joins a sudden reversal early.
    for (const s of scored.slice(0, 2)) target.set(s.symbol, 0.05);
    return;
  }
  for (const s of chosen) target.set(s.symbol, SLOT);
}

function ordersFor(batch: any): Order[] {
  const equity = Number(BigInt(batch.account.equity_quote_units)) / 10 ** quoteScale;
  const cash = Number(BigInt(batch.account.cash_quote_units)) / 10 ** quoteScale;
  if (equity <= 0) return [];
  const positions = new Map<string, Pos>();
  for (const p of batch.account.positions as Pos[]) positions.set(p.symbol, p);

  // Stop-loss first: a position down 7% from cost is sold outright, and its
  // target slot is cleared until the next scheduled decision.
  const sells: Order[] = [];
  for (const pos of positions.values()) {
    const cost = Number(BigInt(pos.cost_quote_units)) / 10 ** quoteScale;
    if (cost > 0 && positionValue(pos) < STOP_LOSS * cost) {
      sells.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol: pos.symbol, qty: pos.qty, max_slippage_bps: SLIP_BPS });
      target.delete(pos.symbol);
    }
  }
  if (sells.length) return sells;

  // Trim / exit anything above its target weight. Sell proceeds cannot fund
  // buys in the same reply, so a rotation sells on one bar and buys the next.
  for (const pos of positions.values()) {
    const want = (target.get(pos.symbol) ?? 0) * equity;
    const have = positionValue(pos);
    if (have - want > 0.03 * equity && have > 0) {
      const frac = Math.min(1, (have - want) / have);
      const qty = (BigInt(pos.qty) * BigInt(Math.round(frac * 1_000_000))) / 1_000_000n;
      if (qty > 0n) {
        sells.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol: pos.symbol, qty: qty.toString(), max_slippage_bps: SLIP_BPS });
      }
    }
  }
  if (sells.length) return sells;

  // Buys: top each chosen symbol up to its target, spending at most the cash
  // on hand (keeping a small buffer) and never breaching the weight cap.
  if (nowT - lastDecisionT > 2) return []; // no drift top-ups between decisions
  const buys: Order[] = [];
  let spendable = cash * 0.995;
  const ranked = [...target.entries()].sort((a, b) => b[1] - a[1]);
  for (const [symbol, weight] of ranked) {
    if (spendable < 2) break;
    const pos = positions.get(symbol);
    const have = pos ? positionValue(pos) : 0;
    const want = Math.min(weight, 0.245) * equity;
    const gap = want - have;
    if (gap < 0.03 * equity) continue;
    const notional = Math.min(gap, spendable);
    if (notional < 1) continue;
    const units = BigInt(Math.floor(notional * 10 ** quoteScale));
    buys.push({ side: 'buy', client_id: `o${++orderSeq}`, symbol, notional_quote_units: units.toString(), max_slippage_bps: SLIP_BPS });
    spendable -= notional;
  }
  return buys.slice(0, 16);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    quoteScale = msg.capital.quote_scale;
    warmupBars = msg.warmup_bars ?? 0;
    for (const s of msg.symbols as SymInfo[]) {
      info.set(s.symbol, s);
      closes.set(s.symbol, []);
    }
  } else if (msg.type === 'batch') {
    for (const bar of msg.bars as Bar[]) {
      const meta = info.get(bar.symbol);
      if (!meta) continue;
      closes.get(bar.symbol)!.push(Number(BigInt(bar.c)) / 10 ** meta.price_scale);
    }
    for (const fill of msg.fills ?? []) {
      if (fill.status === 'filled') filledTrades++;
    }
    const seq: number = msg.seq;
    const warmup = warmupBars;
    let orders: Order[] = [];
    if (seq >= warmup) {
      const t = seq - warmup;
      nowT = t;
      if (t === FIRST_DECISION || (t > FIRST_DECISION && (t - FIRST_DECISION) % REBAL_EVERY === 0)) {
        decide();
      }
      // Late-window guardrail insurance: if fills are still under the minimum
      // trade count near the end, refresh the target so orders keep flowing.
      if (t >= 53 && filledTrades < 8 && target.size === 0) decide();
      orders = ordersFor(msg);
    }
    process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
