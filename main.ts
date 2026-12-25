import fs from "node:fs";

// Clean Water Trend Gate — paper SOL/USDC hourly trend bot.
// Plain JS in a .ts file so `node main.ts` runs it directly.
// Reads tolerant JSON from stdin, writes {"orders":[...]} to stdout.

const SYMBOL = "SOL/USDC";
const STATE_FILE = ".clean-water-state.json";
const DRAWDOWN_NO_BUY = 0.10; // >=10% below peak equity: no new buys
const DRAWDOWN_DE_RISK = 0.15; // >=15% below peak equity: exit position

function num(v) {
  const n = typeof v === "string" ? Number(v.replace(/,/g, "")) : Number(v);
  return Number.isFinite(n) ? n : NaN;
}
function pick(obj, keys) {
  if (!obj || typeof obj !== "object") return NaN;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) {
      const n = num(obj[k]);
      if (Number.isFinite(n)) return n;
    }
  }
  return NaN;
}
function seriesOf(input) {
  if (Array.isArray(input)) return input;
  if (!input || typeof input !== "object") return [];
  for (const k of ["candles", "bars", "prices", "data", "history", "ohlcv", "klines", "series"]) {
    if (Array.isArray(input[k])) return input[k];
    if (input[k] && typeof input[k] === "object") {
      for (const k2 of ["candles", "bars", "prices", "data"]) {
        if (Array.isArray(input[k][k2])) return input[k][k2];
      }
    }
  }
  if (input.market && typeof input.market === "object") return seriesOf(input.market);
  return [];
}
function parseBars(raw) {
  const bars = [];
  for (const item of raw) {
    let close = NaN, high = NaN, low = NaN;
    if (typeof item === "number" || typeof item === "string") {
      close = num(item);
    } else if (Array.isArray(item)) {
      // [ts, open, high, low, close, ...] or [open, high, low, close]
      if (item.length >= 5) { high = num(item[2]); low = num(item[3]); close = num(item[4]); }
      else if (item.length === 4) { high = num(item[1]); low = num(item[2]); close = num(item[3]); }
      else if (item.length >= 1) close = num(item[item.length - 1]);
    } else if (item && typeof item === "object") {
      close = pick(item, ["close", "price", "c", "value", "last", "closePrice"]);
      high = pick(item, ["high", "h", "highPrice"]);
      low = pick(item, ["low", "l", "lowPrice"]);
    }
    if (Number.isFinite(close) && close > 0) {
      bars.push({
        close,
        high: Number.isFinite(high) && high > 0 ? high : close,
        low: Number.isFinite(low) && low > 0 ? low : close,
      });
    }
  }
  return bars;
}
function positionOf(input) {
  let pos = null;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    pos = input.position ?? input.positions ?? input.holding ?? input.holdings ?? null;
  }
  let qty = 0, entry = NaN;
  if (typeof pos === "number" || typeof pos === "string") {
    qty = num(pos) || 0;
  } else if (Array.isArray(pos)) {
    const found = pos.find((p) => p && typeof p === "object" &&
      String(p.symbol ?? p.pair ?? p.asset ?? "").toUpperCase().includes("SOL")) || pos[0];
    if (found) return positionOf({ position: found });
  } else if (pos && typeof pos === "object") {
    qty = pick(pos, ["amount", "quantity", "qty", "size", "units", "shares", "SOL", "sol", "balance", "value"]);
    if (!Number.isFinite(qty)) qty = 0;
    entry = pick(pos, ["entryPrice", "entry_price", "avgEntry", "averagePrice", "avgPrice", "costBasis", "entry", "price"]);
  }
  if (!Number.isFinite(entry) && input && typeof input === "object") {
    entry = pick(input, ["entryPrice", "entry_price", "avgEntry", "averagePrice", "avgPrice"]);
  }
  return { qty: qty > 0 ? qty : 0, entry };
}
function cashOf(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { cash: 1000, explicit: false };
  let raw = input.cash ?? input.balance ?? input.usdc ?? input.USDC ??
    input.availableCash ?? input.available ?? input.capital ?? input.equity ?? input.portfolioValue;
  if (raw && typeof raw === "object") {
    raw = pick(raw, ["USDC", "usdc", "cash", "available", "free", "balance", "total", "equity", "amount"]);
  }
  const cash = num(raw);
  return Number.isFinite(cash) && cash > 0 ? { cash, explicit: true } : { cash: 1000, explicit: false };
}
function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}
function rsi(closes, period = 14) {
  const changes = [];
  for (let i = 1; i < closes.length; i++) changes.push(closes[i] - closes[i - 1]);
  const recent = changes.slice(-period);
  if (!recent.length) return 50;
  let gain = 0, loss = 0;
  for (const c of recent) { if (c > 0) gain += c; else loss -= c; }
  gain /= recent.length; loss /= recent.length;
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}
function atr(bars, period = 14) {
  const trs = [];
  for (let i = 0; i < bars.length; i++) {
    const prevClose = i > 0 ? bars[i - 1].close : bars[i].close;
    trs.push(Math.max(
      bars[i].high - bars[i].low,
      Math.abs(bars[i].high - prevClose),
      Math.abs(bars[i].low - prevClose),
    ));
  }
  const recent = trs.slice(-period);
  return recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : 0;
}
const round6 = (n) => Math.round(n * 1e6) / 1e6;
const fmt = (n) => Number(n.toFixed(2));

// Drawdown guard: track peak equity in the optional local state file.
// Only explicit equity/cash input counts, so a default notional never
// poisons the peak; a state older than 7 days is treated as stale.
function drawdownOf(input, cashInfo, qty, price) {
  let equity = NaN;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    equity = pick(input, ["equity", "portfolioValue", "totalValue", "netWorth"]);
  }
  if (!Number.isFinite(equity) && cashInfo.explicit) equity = cashInfo.cash + qty * price;
  if (!Number.isFinite(equity) || equity <= 0) return { equity: NaN, peak: NaN, drawdown: 0 };
  let peak = equity;
  try {
    const prev = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    const ageMs = Date.now() - Date.parse(prev.updatedAt || "");
    if (Number.isFinite(prev.peakEquity) && prev.peakEquity > 0 &&
        (!Number.isFinite(ageMs) || ageMs < 7 * 24 * 3600 * 1000)) {
      peak = Math.max(peak, prev.peakEquity);
    }
  } catch { /* no prior state: peak starts at current equity */ }
  return { equity, peak, drawdown: peak > 0 ? (peak - equity) / peak : 0 };
}

function decide(input) {
  const bars = parseBars(seriesOf(input));
  if (bars.length < 2) return [];
  const closes = bars.map((b) => b.close);
  const price = closes[closes.length - 1];
  const ema12 = ema(closes, 12);
  const ema26 = ema(closes, 26);
  const r = rsi(closes, 14);
  const a = atr(bars, 14);
  const atrPct = price > 0 ? a / price : 0;
  const { qty, entry } = positionOf(input);
  const cashInfo = cashOf(input);
  const cash = cashInfo.cash;
  const dd = drawdownOf(input, cashInfo, qty, price);

  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify({
      updatedAt: new Date().toISOString(), price, ema12, ema26, rsi: r, atr: a,
      ...(Number.isFinite(dd.equity)
        ? { equity: dd.equity, peakEquity: dd.peak, drawdown: dd.drawdown }
        : {}),
    }));
  } catch { /* state is optional */ }

  // --- Sell rules first: protect an open paper position. ---
  if (qty > 0) {
    const reasons = [];
    if (dd.drawdown >= DRAWDOWN_DE_RISK) {
      reasons.push(`drawdown guard: equity ${fmt(dd.equity)} is ${fmt(dd.drawdown * 100)}% below peak ${fmt(dd.peak)} (>=15%), de-risking`);
    }
    if (Number.isFinite(entry) && entry > 0) {
      const pnl = price / entry - 1;
      if (pnl <= -0.04) reasons.push(`stop-loss ${fmt(pnl * 100)}% from entry ${fmt(entry)}`);
      if (pnl >= 0.08) reasons.push(`take-profit ${fmt(pnl * 100)}% from entry ${fmt(entry)}`);
    }
    if (ema12 < ema26 || price < ema26) {
      reasons.push(`trend break: EMA12 ${fmt(ema12)} vs EMA26 ${fmt(ema26)}, price ${fmt(price)}`);
    }
    if (r > 78) reasons.push(`RSI ${fmt(r)} > 78 (overheated)`);
    if (reasons.length) {
      return [{ side: "sell", symbol: SYMBOL, amount: round6(qty), reason: reasons.join("; ") }];
    }
    return []; // hold: trend intact, no pyramiding
  }

  // --- Buy rule: clean uptrend only, sane momentum and volatility. ---
  if (dd.drawdown >= DRAWDOWN_NO_BUY) return []; // drawdown guard: sit out
  const uptrend = ema12 > ema26 && price > ema26;
  const momentumOk = r >= 45 && r <= 68;
  const volatilityOk = atrPct >= 0.0002 && atrPct <= 0.08;
  if (uptrend && momentumOk && volatilityOk && cash > 0) {
    let spend = cash * 0.20; // max 20% of cash per entry
    if (atrPct > 0.03) spend *= 0.5; // halve size when hourly swings are wide
    const amount = round6(spend / price);
    if (amount > 0) {
      return [{
        side: "buy", symbol: SYMBOL, amount,
        reason: `uptrend EMA12 ${fmt(ema12)} > EMA26 ${fmt(ema26)}, price ${fmt(price)} > EMA26, RSI ${fmt(r)} in 45-68, ATR ${fmt(atrPct * 100)}% of price; spend ${fmt(spend)} USDC (<=20% cash)`,
      }];
    }
  }
  return [];
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { buf += chunk; });
process.stdin.on("end", () => {
  let orders = [];
  try {
    const text = buf.trim();
    if (text) orders = decide(JSON.parse(text));
  } catch { orders = []; }
  process.stdout.write(JSON.stringify({ orders }) + "\n");
});

// Revision: Fix badge Clean Water — README badge corrected for make.fun bounty u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.
