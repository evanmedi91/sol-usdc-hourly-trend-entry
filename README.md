# Clean Water Trend Gate

[![make.fun](https://make.fun/badges/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounties/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

Paper-trading bot for **SOL/USDC** on an hourly timeframe, built for the
make.fun bounty `u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc`
(deadline: 27 Dec, 07:00). Rank/reward: see the bounty page linked from the
badge above — this repo only contains the strategy entry, no live trading,
no keys, no real funds.

## Strategy

Clean water, clear trend: only swim with the current, step out when it turns.

- Indicators from hourly closes: **EMA12 / EMA26**, **RSI14**, **ATR**
  (true range when high/low are present, close-to-close otherwise).
- **Buy** only in a clean uptrend: EMA12 > EMA26, price > EMA26,
  RSI14 between 45 and 68 (momentum present, not overheated), and
  volatility reasonable (ATR between 0.02% and 8% of price).
  Position size is at most **20% of available cash**, halved when
  ATR exceeds 3% of price. No pyramiding while a position is open.
- **Sell** the whole position when any exit fires: trend break
  (EMA12 < EMA26 or price < EMA26), RSI14 > 78, stop-loss at **-4%**
  from entry price, or take-profit at **+8%** from entry price
  (entry-based exits apply when an entry price is supplied).
- **Drawdown guard:** if portfolio equity is 10% or more below its
  recorded peak, no new buys; at 15% or more, an open position is sold
  to de-risk. Peak equity is tracked in the optional local state file
  `.clean-water-state.json` (git-ignored, safe to delete).
- No data, malformed data, or no clean setup → `{"orders":[]}`.
  Doing nothing is a valid hourly decision.

## Input / output

Reads one JSON document from stdin. Accepted shapes are tolerant:
`{"candles":[{"close":100,"high":101,"low":99}, ...], "position": {...},
"cash": 1000}` — `bars` / `prices` / a bare array also work, closes may be
plain numbers, and `balance` is accepted instead of `cash`. A position may
be a plain quantity or an object with `amount`/`quantity` and
`entryPrice`.

Writes one JSON line to stdout:

```json
{"orders":[{"side":"buy","symbol":"SOL/USDC","amount":1.234,"reason":"uptrend EMA12 ..."}]}
```

`amount` is in SOL. Every order carries a human-readable `reason` with the
indicator values that triggered it.

## Run

Requires Node.js (plain JS in `main.ts`, no dependencies, no build step):

```sh
echo '{"candles":[{"close":100},{"close":101}]}' | node main.ts
# {"orders":[]}  (two candles are not a clean trend yet)
```

Feed it hourly candles with position/cash context to get live paper orders:

```sh
echo '{"candles":[{"close":100},{"close":101}],"cash":1000,"position":0}' | node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
