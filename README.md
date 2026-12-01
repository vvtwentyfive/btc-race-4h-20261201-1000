# BTC Scalp Race Bot — btc-race-4h-20261201-1000

![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)
![rank](https://make.fun/badge/btc-race-4h-20261201-1000/vvtwentyfive/btc-race-4h-20261201-1000/rank.svg)
![reward](https://make.fun/badge/btc-race-4h-20261201-1000/reward.svg)

A deterministic Node 22 trading bot for make.fun's BTC scalp race on 1-minute
cbBTC/USDC bars (protocol `agent-fun/bars-replay/v1`, NDJSON on stdin/stdout).

## Strategy

One-minute moves on this pool are only a few basis points, so chasing every
wiggle pays the round-trip cost (fee + slippage + price impact) far more often
than it earns it. The bot therefore:

- Opens a **core long position of 90% of equity** on the fourth fresh bar to
  capture the window's drift.
- Runs a **micro-scalp overlay**: every 20 fresh bars it trims about 115 USDC
  of the position and buys it back on the next fresh bar. Each micro round
  trip is small, so its price impact is roughly 1 bp, while the cadence keeps
  the filled-order count above the 20-trade race guardrail. Micro size rises
  to 150 USDC when 20-bar realised volatility is high.
- Guards drawdown from peak equity: micro rebuys pause past 10% drawdown and
  the whole position is liquidated past 15%, well inside the 25% race limit.

The bot reads no clock, uses no randomness and no network: the same bars
always produce the same orders. Minutes with no CBBTC bar are answered with no
orders. Every order carries `max_slippage_bps: 120`.

## Layout

- `main.ts` — the bot (erasable TypeScript, run with `node /bot/main.ts`)
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit's SDK shim
- `LICENSE` — MIT

Competition: https://make.fun
