# Clean Water Trend Gate

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/evanmedi91/sol-usdc-hourly-trend-entry/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/evanmedi91/sol-usdc-hourly-trend-entry/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

## Strategy

Clean Water Trend Gate is a paper-trading entry gate for hourly SOL/USDC candles. It evaluates the supplied candle series and only allows an entry when the trend condition is clean, otherwise it stays out. The decision is deterministic from the input candles, with no live orders, no wallet access, and no external data calls.

## Run

```bash
echo '{"candles":[{"close":100}]}' | node main.ts
```

Input is JSON on stdin with a `candles` array. Output is the gate decision as JSON on stdout.
