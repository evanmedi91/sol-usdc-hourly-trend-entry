// Clean Water Trend Gate — hourly bars paper bot, agent-fun/bars-replay/v1.
// Self-contained: node:readline only, deterministic, O(1) work per bar.
// Trend gate: EMA(6) above EMA(18), close above EMA(18), Wilder-style
// momentum (EMA of gains/losses) between 45 and 72. Exit on trend break,
// -4% stop, +8% take-profit, or momentum above 80. At most 3 positions,
// at most 4 orders per bar, each buy at most 15% of equity and at most
// 2% of the shallowest pool depth, slippage capped at 100 bps.
import { createInterface } from 'node:readline';

const FAST = 6, SLOW = 18, MAX_POS = 3, MAX_ORDERS = 4;
const WEIGHT = 0.15, SLIP = 100; // 15% of equity per buy, 1% slippage cap
const kf = 2 / (FAST + 1), ks = 2 / (SLOW + 1), km = 1 / 14;

let hello = null, seq = -1, counter = 0;
const sym = new Map(); // symbol -> indicator state
const scale = new Map(); // symbol -> {price, qty}

function stateOf(s) {
  let st = sym.get(s);
  if (!st) { st = { n: 0, ef: 0, es: 0, gain: 0, loss: 0, prev: 0, close: 0, depth: 0 }; sym.set(s, st); }
  return st;
}

function onBar(bar) {
  const sc = scale.get(bar.symbol);
  if (!sc) return;
  const close = Number(bar.c) / 10 ** sc.price;
  if (!(close > 0)) return;
  const st = stateOf(bar.symbol);
  if (st.n === 0) { st.ef = close; st.es = close; st.prev = close; }
  else {
    const d = close - st.prev;
    st.gain += km * ((d > 0 ? d : 0) - st.gain);
    st.loss += km * ((d < 0 ? -d : 0) - st.loss);
    st.ef += kf * (close - st.ef);
    st.es += ks * (close - st.es);
    st.prev = close;
  }
  st.n += 1; st.close = close;
  st.depth = Math.min(...bar.c_depth.map((x) => Number(x)));
}

function momentum(st) {
  if (st.loss === 0) return st.gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + st.gain / st.loss);
}

function valueUnits(symbol, qtyRaw) {
  const sc = scale.get(symbol), st = sym.get(symbol);
  if (!sc || !st) return 0;
  return Number(BigInt(qtyRaw)) / 10 ** sc.qty * st.close * 10 ** hello.capital.quote_scale;
}

function decide(batch) {
  const orders = [];
  const cash = Number(batch.account.cash_quote_units);
  const equity = Number(batch.account.equity_quote_units);
  const held = new Map(batch.account.positions.map((p) => [p.symbol, p]));
  const warm = hello.warmup_bars && seq < hello.warmup_bars;
  if (warm || !(equity > 0)) return orders;
  const minNotional = Number(hello.fees.min_notional_quote_units);
  const depthUnit = 10 ** (hello.capital.quote_scale - 6);

  for (const [symbol, pos] of held) {
    if (orders.length >= MAX_ORDERS) break;
    const st = sym.get(symbol);
    if (!st || st.n < 2) continue;
    const cost = Number(pos.cost_quote_units);
    const pnl = cost > 0 ? valueUnits(symbol, pos.qty) / cost - 1 : 0;
    if (st.ef < st.es || st.close < st.es || pnl <= -0.04 || pnl >= 0.08 || momentum(st) > 80) {
      orders.push({ side: 'sell', client_id: 'o' + (++counter), symbol, qty: String(pos.qty), max_slippage_bps: SLIP });
    }
  }
  let open = held.size;
  for (const bar of batch.bars) {
    if (orders.length >= MAX_ORDERS || open >= MAX_POS) break;
    if (held.has(bar.symbol)) continue;
    const st = sym.get(bar.symbol);
    if (!st || st.n < SLOW) continue;
    const m = momentum(st);
    if (!(st.ef > st.es && st.close > st.es && m >= 45 && m <= 72)) continue;
    let spend = Math.min(cash * 0.3, equity * WEIGHT, st.depth * depthUnit * 0.02);
    spend = Math.floor(spend);
    if (spend < minNotional) continue;
    orders.push({ side: 'buy', client_id: 'o' + (++counter), symbol: bar.symbol, notional_quote_units: String(spend), max_slippage_bps: SLIP });
    open += 1;
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    hello = msg;
    for (const s of msg.symbols) scale.set(s.symbol, { price: s.price_scale, qty: s.qty_scale });
  } else if (msg.type === 'batch') {
    seq = msg.seq;
    for (const bar of msg.bars) onBar(bar);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders: decide(msg) }) + '\n');
  } else if (msg.type === 'done') {
    rl.close();
  }
});
