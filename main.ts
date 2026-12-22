// Clean hourly Solana paper bot: Donchian channel breakout, long only.
//
// A symbol earns a position only by closing above the highest high of its
// previous twenty hourly bars while also sitting above its 24-bar average —
// a fresh high with the day trend behind it, not a bounce inside a slide.
// At most four positions run at once, each near 18% of equity. A position
// leaves on a close below the lowest low of the previous ten bars, on a 6%
// fall from its highest close since entry, or at 5% under cost, whichever
// comes first; after an exit the symbol cools down for six bars so the same
// breakout cannot immediately re-buy itself. Deterministic throughout: the
// same bars always produce the same orders.

import { BPS, runBars, type OrderInput } from './vendor/makefun-bars.ts';

const BREAKOUT_BARS = 20;
const EXIT_BARS = 10;
const AVERAGE_BARS = 24;
const MAX_POSITIONS = 4;
const WEIGHT_BPS = 1800n;
const TRAIL = 0.94;
const HARD_STOP_NUM = 95n;
const COOLDOWN_BARS = 6;
const SLIPPAGE_BPS = 150;

interface Track {
  highs: number[];
  lows: number[];
  closes: number[];
  peakClose: number;
  cooldownUntil: number;
}

const tracks = new Map<string, Track>();

function trackFor(symbol: string): Track {
  let track = tracks.get(symbol);
  if (!track) {
    track = { highs: [], lows: [], closes: [], peakClose: 0, cooldownUntil: -1 };
    tracks.set(symbol, track);
  }
  return track;
}

function mean(values: number[]): number {
  return values.reduce((a, x) => a + x, 0) / values.length;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const track = trackFor(bar.symbol);
      track.highs.push(Number(bar.h));
      track.lows.push(Number(bar.l));
      track.closes.push(Number(bar.c));
      if (track.closes.length > 72) {
        track.highs.shift();
        track.lows.shift();
        track.closes.shift();
      }
      if (state.positions.has(bar.symbol)) {
        track.peakClose = Math.max(track.peakClose, Number(bar.c));
      }
    }
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const selling = new Set<string>();
    for (const [symbol, held] of state.positions) {
      const track = trackFor(symbol);
      const last = track.closes[track.closes.length - 1];
      const priorLows = track.lows.slice(-EXIT_BARS - 1, -1);
      const channelExit = priorLows.length === EXIT_BARS && last < Math.min(...priorLows);
      const trailExit = track.peakClose > 0 && last < track.peakClose * TRAIL;
      const hardStop = state.value(symbol, held.qty) * 100n < held.cost * HARD_STOP_NUM;
      if (channelExit || trailExit || hardStop) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIPPAGE_BPS });
        selling.add(symbol);
        track.cooldownUntil = state.seq + COOLDOWN_BARS;
        track.peakClose = 0;
      }
    }

    const candidates: { symbol: string; strength: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (state.positions.has(symbol)) continue;
      const track = trackFor(symbol);
      if (state.seq <= track.cooldownUntil) continue;
      if (track.closes.length < AVERAGE_BARS + 1) continue;
      const last = track.closes[track.closes.length - 1];
      const priorHigh = Math.max(...track.highs.slice(-BREAKOUT_BARS - 1, -1));
      const average = mean(track.closes.slice(-AVERAGE_BARS));
      if (last > priorHigh && last > average) {
        candidates.push({ symbol, strength: last / priorHigh - 1 });
      }
    }
    candidates.sort((a, b) => b.strength - a.strength || (a.symbol < b.symbol ? -1 : 1));

    // Market-breadth gate: a lone breakout while the rest of the universe
    // sits under its day average is usually a head-fake, so new entries
    // need at least two symbols above their 24-bar average first.
    let aboveAverage = 0;
    for (const { symbol } of state.hello.symbols) {
      const track = trackFor(symbol);
      if (track.closes.length < AVERAGE_BARS) continue;
      if (track.closes.at(-1)! > mean(track.closes.slice(-AVERAGE_BARS))) aboveAverage++;
    }
    if (aboveAverage < 2) return orders.slice(0, state.hello.caps.max_orders_per_bar);

    const { caps, fees } = state.hello;
    const capSlice = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    const target = (WEIGHT_BPS * state.equity) / BPS;
    let cash = state.cash;
    let room = MAX_POSITIONS - state.positions.size;
    for (const candidate of candidates) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let slice = target < capSlice ? target : capSlice;
      if (cash < slice) slice = cash;
      if (slice < BigInt(fees.min_notional_quote_units)) break;
      orders.push({
        side: 'buy',
        symbol: candidate.symbol,
        notional_quote_units: slice,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      trackFor(candidate.symbol).peakClose = trackFor(candidate.symbol).closes.at(-1) ?? 0;
      cash -= slice;
      room--;
    }
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
