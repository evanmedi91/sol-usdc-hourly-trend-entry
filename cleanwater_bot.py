# Clean Water, Trend Gate -- deterministic paper bot for the
# bars-replay hourly harness. Reads a hello line, then one batch
# line at a time on stdin, and answers each batch with one reply
# line carrying its orders and the same seq. Paper money only;
# no clock, no randomness, no network.
#
# Strategy: this is a clean, mostly-in-or-mostly-out trend gate
# built for a single hourly SOL/USDC tape (it still handles any
# symbol list the hello announces). A symbol is bought only when
# three witnesses agree: the close is above its 20-bar EMA, the
# 8-bar EMA is above the 20-bar EMA, and the 12-bar return is
# positive. When the gate is open the bot commits most of the
# equity (never quite all, so fees and slippage cannot strand
# it); when the gate closes it sells down to cash and waits,
# because beating buy-and-hold in a falling tape is mostly
# about not being there. A hard stop nine percent under the
# entry close and a trailing stop seven percent under the best
# close since entry override the gate, followed by a ten-bar
# cooldown. Decisions are taken every third bar; stops are
# checked every bar. During warmup a modest equal basket keeps
# the book from idling through the whole window.
import json
import sys

DECIDE_EVERY = 3
INVEST_BPS = 9200
MAX_WEIGHT_BPS = 9200
MIN_TRADE_BPS = 200
SLIPPAGE_BPS = 250
TRAIL_STOP = 0.93
HARD_STOP = 0.91
COOLDOWN_BARS = 10
FAST_SPAN = 8
SLOW_SPAN = 20
RETURN_BARS = 12


def ema(values, span):
    if not values:
        return None
    alpha = 2.0 / (span + 1.0)
    acc = float(values[0])
    for v in values[1:]:
        acc = alpha * v + (1.0 - alpha) * acc
    return acc


class TrendGate:
    def __init__(self, hello):
        self.meta = {s["symbol"]: s for s in hello["symbols"]}
        self.quote_scale = hello["capital"]["quote_scale"]
        self.warmup = hello.get("warmup_bars", 0)
        self.closes = {name: [] for name in self.meta}
        self.latest = {}
        self.cash = int(hello["capital"]["quote_units"])
        self.equity = self.cash
        self.positions = {}
        self.entry_close = {}
        self.peak_close = {}
        self.cooldown_until = {}
        self.seq = -1
        self.counter = 0

    def apply(self, batch):
        self.seq = batch["seq"]
        for bar in batch["bars"]:
            name = bar["symbol"]
            self.latest[name] = bar
            self.closes.setdefault(name, []).append(int(bar["c"]))
            if name in self.positions:
                close = int(bar["c"])
                if close > self.peak_close.get(name, 0):
                    self.peak_close[name] = close
        account = batch["account"]
        self.cash = int(account["cash_quote_units"])
        self.equity = int(account["equity_quote_units"])
        held = {p["symbol"]: int(p["qty"]) for p in account["positions"]}
        for name in held:
            if name not in self.positions and name in self.latest:
                close = int(self.latest[name]["c"])
                self.entry_close[name] = close
                self.peak_close[name] = close
        for name in list(self.entry_close):
            if name not in held:
                del self.entry_close[name]
                self.peak_close.pop(name, None)
        self.positions = held

    def held_value(self, name):
        qty = self.positions.get(name, 0)
        bar = self.latest.get(name)
        meta = self.meta.get(name)
        if qty <= 0 or bar is None or meta is None:
            return 0
        scale = 10 ** (meta["qty_scale"] + meta["price_scale"])
        return qty * int(bar["c"]) * 10 ** self.quote_scale // scale

    def gate_open(self, name):
        closes = self.closes.get(name, [])
        if len(closes) < SLOW_SPAN + RETURN_BARS:
            return None
        fast = ema(closes, FAST_SPAN)
        slow = ema(closes, SLOW_SPAN)
        last = float(closes[-1])
        base = closes[-1 - RETURN_BARS]
        if fast is None or slow is None or base <= 0:
            return None
        return last > slow and fast > slow and last > base

    def targets(self):
        names = sorted(self.meta)
        states = {n: self.gate_open(n) for n in names}
        if all(v is None for v in states.values()):
            each = min(INVEST_BPS // max(1, len(names)), MAX_WEIGHT_BPS)
            return {n: each for n in names}
        open_names = [n for n in names if states[n]]
        if not open_names:
            return {}
        each = min(INVEST_BPS // len(open_names), MAX_WEIGHT_BPS)
        return {n: each for n in open_names}

    def order(self, side, name, amount):
        self.counter += 1
        key = "notional_quote_units" if side == "buy" else "qty"
        return {"side": side, "client_id": "gate-%d" % self.counter,
                "symbol": name, key: str(amount),
                "max_slippage_bps": SLIPPAGE_BPS}

    def stopped(self, name):
        bar = self.latest.get(name)
        if bar is None or name not in self.entry_close:
            return False
        close = int(bar["c"])
        return (close < TRAIL_STOP * self.peak_close.get(name, close)
                or close < HARD_STOP * self.entry_close[name])

    def decide(self):
        if self.seq < self.warmup:
            return []
        orders = []
        stopped_names = set()
        for name in sorted(self.positions):
            qty = self.positions[name]
            if qty > 0 and self.stopped(name):
                orders.append(self.order("sell", name, qty))
                stopped_names.add(name)
                self.cooldown_until[name] = self.seq + COOLDOWN_BARS
        if self.seq != self.warmup and self.seq % DECIDE_EVERY != 0:
            return orders
        want = self.targets()
        min_trade = self.equity * MIN_TRADE_BPS // 10000
        for name in sorted(self.positions):
            qty = self.positions[name]
            if qty <= 0 or name in stopped_names:
                continue
            held = self.held_value(name)
            goal = self.equity * want.get(name, 0) // 10000
            if goal <= 0:
                orders.append(self.order("sell", name, qty))
            elif held > goal + max(min_trade, goal // 4):
                excess = held - goal
                sell_qty = qty * excess // max(1, held)
                if sell_qty > 0:
                    orders.append(self.order("sell", name, sell_qty))
        budget = self.cash
        for name in sorted(want, key=lambda n: -want[n]):
            if name in stopped_names:
                continue
            if self.seq < self.cooldown_until.get(name, -1):
                continue
            goal = self.equity * want[name] // 10000
            spend = min(goal - self.held_value(name), budget)
            if spend >= max(min_trade, 1_000_000):
                orders.append(self.order("buy", name, spend))
                budget -= spend
        return orders[:16]


def main():
    bot = None
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        msg = json.loads(line)
        kind = msg.get("type")
        if kind == "hello":
            bot = TrendGate(msg)
        elif kind == "batch" and bot is not None:
            bot.apply(msg)
            reply = {"type": "reply", "seq": msg["seq"],
                     "orders": bot.decide()}
            sys.stdout.write(json.dumps(reply, separators=(",", ":")) + "\n")
            sys.stdout.flush()
        elif kind == "done":
            return


if __name__ == "__main__":
    main()
