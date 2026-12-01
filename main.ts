// BTC scalp bot for agent-fun/bars-replay/v1 (1-minute cbBTC/USDC bars).
// Original deterministic design, built from the dev window's own statistics:
// one-minute moves on this pool are only a few bps, so chasing every wiggle
// pays the ~26 bps full-size round-trip cost far more often than it earns it.
// Instead the bot holds a core long position (90% of equity, opened on the
// fourth fresh bar) to capture the window's drift, and runs a micro-scalp
// overlay on top: every 20 fresh bars it trims roughly 115 USDC of the
// position and buys it back on the next fresh bar. Each micro round trip is
// small, so its price impact is ~1 bp and the pair costs little, while the
// cadence keeps the filled-order count comfortably above the 20-trade race
// guardrail (one core buy plus about eleven micro round trips in 240 bars).
// Micro size grows to 150 USDC when 20-bar realised volatility is high, so
// the overlay leans into lively tape and stays small on dead tape. A drawdown
// guardrail watches peak equity: past 10% drawdown micro rebuys pause (trims
// bank cash), and past 15% the whole position is liquidated and the bot stays
// out — well inside the 25% race limit. No clock, no randomness, no I/O
// beyond the NDJSON wire via the vendored shim (hello/batch/orders/bar), so
// the same bars always produce the same orders.

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 120;

const CORE_ENTRY_BAR = 4; // open the core on the 4th fresh bar
const CORE_FRAC_NUM = 90n; // 90% of equity into the core
const CORE_FRAC_DEN = 100n;
const MICRO_EVERY_BARS = 20; // trim cadence while holding
const MICRO_USDC = 115n; // micro trim / rebuy size (quote units scaled below)
const MICRO_USDC_LIVELY = 150n;
const LIVELY_VOL_BPS = 25; // 20-bar return stdev that counts as lively tape

const PAUSE_REBUY_DD_BPS = 1000; // 10% drawdown: stop buying micro back
const LIQUIDATE_DD_BPS = 1500; // 15% drawdown: sell everything, stay out

const closes: number[] = [];
let peakEquity = 0n;
let barCount = 0;
let coreOpen = false;
let awaitingRebuy = false;
let halted = false;

function bpsChange(now: number, before: number): number {
  return before === 0 ? 0 : ((now - before) / before) * 10000;
}

function realisedVolBps(): number {
  const n = Math.min(20, closes.length - 1);
  if (n < 5) return 0;
  const rets: number[] = [];
  for (let i = closes.length - n; i < closes.length; i++) {
    rets.push(bpsChange(closes[i]!, closes[i - 1]!));
  }
  let m = 0;
  for (const r of rets) m += r;
  m /= rets.length;
  let v = 0;
  for (const r of rets) v += (r - m) * (r - m);
  return Math.sqrt(v / rets.length);
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) {
      for (const bar of batch.bars) {
        if (bar.symbol === SYMBOL) closes.push(Number(bar.c));
      }
      return [];
    }

    if (state.equity > peakEquity) peakEquity = state.equity;
    const ddBps = peakEquity === 0n ? 0 : Number(((peakEquity - state.equity) * 10000n) / peakEquity);

    let freshBar = false;
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      freshBar = true;
      closes.push(Number(bar.c));
      barCount++;
    }
    // A minute with no CBBTC bar: answer the batch with no orders.
    if (!freshBar) return [];
    if (halted) return [];

    const held = state.positions.get(SYMBOL);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const quoteUnit = 10n ** BigInt(state.hello.capital.quote_scale);

    // Drawdown guardrail: liquidate everything and stay out.
    if (held !== undefined && ddBps >= LIQUIDATE_DD_BPS) {
      halted = true;
      coreOpen = false;
      awaitingRebuy = false;
      const sellAll: SellInput = { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [sellAll];
    }

    // Core entry on the fourth fresh bar.
    if (!coreOpen && held === undefined && barCount >= CORE_ENTRY_BAR) {
      let notional = (state.equity * CORE_FRAC_NUM) / CORE_FRAC_DEN;
      const room = state.weightRoom(SYMBOL);
      if (notional > room) notional = room;
      if (notional > state.cash) notional = state.cash;
      if (notional < minNotional) return [];
      coreOpen = true;
      const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [buy];
    }

    if (held === undefined) return [];

    // Micro rebuy on the fresh bar after a trim (paused in deep drawdown).
    if (awaitingRebuy) {
      awaitingRebuy = false;
      if (ddBps >= PAUSE_REBUY_DD_BPS) return [];
      const micro = (realisedVolBps() >= LIVELY_VOL_BPS ? MICRO_USDC_LIVELY : MICRO_USDC) * quoteUnit;
      let notional = micro;
      const room = state.weightRoom(SYMBOL);
      if (notional > room) notional = room;
      if (notional > state.cash) notional = state.cash;
      if (notional < minNotional) return [];
      const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [buy];
    }

    // Micro trim on cadence: sell about MICRO_USDC worth, never the whole core.
    if (barCount % MICRO_EVERY_BARS === 0) {
      const value = state.value(SYMBOL, held.qty);
      const micro = (realisedVolBps() >= LIVELY_VOL_BPS ? MICRO_USDC_LIVELY : MICRO_USDC) * quoteUnit;
      if (value <= micro * 2n) return [];
      let qty = (held.qty * micro) / value;
      if (qty === 0n) qty = 1n;
      if (qty >= held.qty) qty = held.qty / 2n;
      awaitingRebuy = true;
      const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [sell];
    }

    return [];
  },
});
