/**
 * Event-Driven Market Volatility & Tick Dislocation Regime Engine
 * 
 * Replaces hardcoded wall-clock/time-of-day clocks with purely event-driven triggers
 * on Robinhood Chain (Chain ID 4663):
 * 
 * - CALM (Default): tickMoveBps60s < 10 bps AND venueDivergenceBps < 3 bps
 *   Fast-paths the single best pool in <10ms with a 0–1 bps minAmountOut safety buffer.
 * 
 * - ACTIVE_DISLOCATION: venueDivergenceBps >= 3 bps OR swapCount60s >= 2.5x EMA OR quoteRps30s >= 3x EMA
 *   Runs 5-point convex split optimization across v3 and unhooked v4 pools.
 * 
 * - HIGH_VOLATILITY: tickMoveBps60s >= 15 bps
 *   Expands pool search across 5, 30, and 100 bps tiers, 10s quote TTL, and 2 bps micro-slippage buffer.
 */

import { TickDislocationEngine, type EventRegime, type EventRegimeDetails } from './dislocation.js';

export type { EventRegime, EventRegimeDetails };

export type MarketRegime = 'REGULAR_HOURS' | 'OPEN_CLOSE_VOLATILITY' | 'EXTENDED_HOURS' | EventRegime;

export interface RegimeDetails {
  marketRegime: MarketRegime;
  eventRegime?: EventRegime;
  tickDriftBufferBps: number;
  sessionDescription: string;
  isEquityMarketOpen: boolean;
  estTime: string;
  bufferMultiplier: bigint; // e.g. 99985n for 1.5 bps (out of 100,000)
  staleTickArbitragePriority: boolean;
  boost2HopBridge: boolean;

  // Event-driven parameters (Zero hardcoded clocks)
  venueDivergenceBps?: number;
  tickMoveBps60s?: number;
  swapCount60s?: number;
  volumeUsd60s?: number;
  quoteRps30s?: number;
  swapCountEmaRatio?: number;
  quoteRpsEmaRatio?: number;
  quoteTtlMs?: number;
  microSlippageBufferBps?: number;
  expandPoolSearch?: boolean;
  runConvexSplit?: boolean;
  fastPathSingleVenue?: boolean;
}

/**
 * Returns event-driven regime details for a given pair directly from the in-memory tracker
 */
export function getEventRegime(pairKey: string = 'weth-usdg', now: number = Date.now()): EventRegimeDetails {
  return TickDislocationEngine.getInstance().classifyRegime(pairKey, now);
}

export function getRegimeDetails(regime: MarketRegime, estTime: string = '12:00 ET'): RegimeDetails {
  switch (regime) {
    case 'CALM':
      return {
        marketRegime: 'CALM',
        eventRegime: 'CALM',
        tickDriftBufferBps: 0.5,
        sessionDescription: 'Calm Event-Driven Market (Spread < 3 bps, Drift < 10 bps)',
        isEquityMarketOpen: true,
        estTime,
        bufferMultiplier: 99995n, // 0.5 bps buffer
        staleTickArbitragePriority: false,
        boost2HopBridge: false,
        venueDivergenceBps: 0,
        tickMoveBps60s: 0,
        swapCount60s: 0,
        volumeUsd60s: 0,
        quoteRps30s: 0,
        quoteTtlMs: 30_000,
        microSlippageBufferBps: 0,
        expandPoolSearch: false,
        runConvexSplit: false,
        fastPathSingleVenue: true,
      };
    case 'ACTIVE_DISLOCATION':
      return {
        marketRegime: 'ACTIVE_DISLOCATION',
        eventRegime: 'ACTIVE_DISLOCATION',
        tickDriftBufferBps: 1.0,
        sessionDescription: 'Active Dislocation Regime (Spread >= 3 bps or Velocity Spike)',
        isEquityMarketOpen: true,
        estTime,
        bufferMultiplier: 99990n, // 1.0 bps buffer
        staleTickArbitragePriority: true,
        boost2HopBridge: false,
        venueDivergenceBps: 3,
        tickMoveBps60s: 5,
        swapCount60s: 5,
        volumeUsd60s: 10_000,
        quoteRps30s: 2.0,
        quoteTtlMs: 30_000,
        microSlippageBufferBps: 1,
        expandPoolSearch: false,
        runConvexSplit: true,
        fastPathSingleVenue: false,
      };
    case 'HIGH_VOLATILITY':
      return {
        marketRegime: 'HIGH_VOLATILITY',
        eventRegime: 'HIGH_VOLATILITY',
        tickDriftBufferBps: 2.0,
        sessionDescription: 'High Volatility Regime (60s Tick Drift >= 15 bps)',
        isEquityMarketOpen: true,
        estTime,
        bufferMultiplier: 99980n, // 2.0 bps buffer
        staleTickArbitragePriority: true,
        boost2HopBridge: false,
        venueDivergenceBps: 5,
        tickMoveBps60s: 16,
        swapCount60s: 10,
        volumeUsd60s: 50_000,
        quoteRps30s: 5.0,
        quoteTtlMs: 10_000,
        microSlippageBufferBps: 2,
        expandPoolSearch: true,
        runConvexSplit: true,
        fastPathSingleVenue: false,
      };
    case 'REGULAR_HOURS':
      return {
        marketRegime: 'REGULAR_HOURS',
        tickDriftBufferBps: 1.5,
        sessionDescription: 'US Equities Regular Hours (NYSE/NASDAQ Open)',
        isEquityMarketOpen: true,
        estTime,
        bufferMultiplier: 99985n, // 100,000 - 15
        staleTickArbitragePriority: false,
        boost2HopBridge: false,
        quoteTtlMs: 30_000,
        microSlippageBufferBps: 0,
        expandPoolSearch: false,
        runConvexSplit: false,
        fastPathSingleVenue: true,
      };
    case 'OPEN_CLOSE_VOLATILITY':
      return {
        marketRegime: 'OPEN_CLOSE_VOLATILITY',
        tickDriftBufferBps: 3.5,
        sessionDescription: 'Market Open/Close Volatility Auction Window',
        isEquityMarketOpen: true,
        estTime,
        bufferMultiplier: 99965n, // 100,000 - 35
        staleTickArbitragePriority: true,
        boost2HopBridge: false,
        quoteTtlMs: 10_000,
        microSlippageBufferBps: 2,
        expandPoolSearch: true,
        runConvexSplit: true,
        fastPathSingleVenue: false,
      };
    case 'EXTENDED_HOURS':
    default:
      return {
        marketRegime: 'EXTENDED_HOURS',
        tickDriftBufferBps: 4.0,
        sessionDescription: 'Overnight / Weekend Extended Hours',
        isEquityMarketOpen: false,
        estTime,
        bufferMultiplier: 99960n, // 100,000 - 40
        staleTickArbitragePriority: false,
        boost2HopBridge: true,
        quoteTtlMs: 30_000,
        microSlippageBufferBps: 0,
        expandPoolSearch: false,
        runConvexSplit: false,
        fastPathSingleVenue: true,
      };
  }
}

/**
 * Returns the current market regime for any given timestamp or pair
 */
export function getMarketRegime(dateOrPair: Date | string = new Date()): RegimeDetails {
  // If a string pairKey is provided, evaluate event-driven regime directly!
  if (typeof dateOrPair === 'string') {
    const eventDetails = TickDislocationEngine.getInstance().classifyRegime(dateOrPair);
    const details = getRegimeDetails(eventDetails.regime);
    return {
      ...details,
      venueDivergenceBps: eventDetails.venueDivergenceBps,
      tickMoveBps60s: eventDetails.tickMoveBps60s,
      swapCount60s: eventDetails.swapCount60s,
      volumeUsd60s: eventDetails.volumeUsd60s,
      quoteRps30s: eventDetails.quoteRps30s,
      swapCountEmaRatio: eventDetails.swapCountEmaRatio,
      quoteRpsEmaRatio: eventDetails.quoteRpsEmaRatio,
      quoteTtlMs: eventDetails.quoteTtlMs,
      microSlippageBufferBps: eventDetails.microSlippageBufferBps,
      expandPoolSearch: eventDetails.expandPoolSearch,
      runConvexSplit: eventDetails.runConvexSplit,
      fastPathSingleVenue: eventDetails.fastPathSingleVenue,
    };
  }

  const date = dateOrPair as Date;
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hour12: false,
  });

  const parts = formatter.formatToParts(date);
  const partMap: Record<string, string> = {};
  for (const p of parts) {
    partMap[p.type] = p.value;
  }

  const weekday = partMap['weekday']; // 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'
  const hour = parseInt(partMap['hour'] || '0', 10);
  const minute = parseInt(partMap['minute'] || '0', 10);
  const estTime = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} ET`;

  const isWeekend = weekday === 'Sat' || weekday === 'Sun';

  if (isWeekend) {
    return {
      marketRegime: 'EXTENDED_HOURS',
      tickDriftBufferBps: 4.0,
      sessionDescription: 'Weekend Trading (Extended Hours)',
      isEquityMarketOpen: false,
      estTime,
      bufferMultiplier: 99960n,
      staleTickArbitragePriority: false,
      boost2HopBridge: true,
      quoteTtlMs: 30_000,
      microSlippageBufferBps: 0,
      expandPoolSearch: false,
      runConvexSplit: false,
      fastPathSingleVenue: true,
    };
  }

  // Weekday minute of the day (0 - 1439)
  const currentMinutes = hour * 60 + minute;
  const t0925 = 9 * 60 + 25; // 565
  const t0945 = 9 * 60 + 45; // 585
  const t1550 = 15 * 60 + 50; // 950
  const t1605 = 16 * 60 + 5; // 965

  // 1. Regular Hours: Mon-Fri 09:45 - 15:50 ET
  if (currentMinutes >= t0945 && currentMinutes < t1550) {
    return {
      marketRegime: 'REGULAR_HOURS',
      tickDriftBufferBps: 1.5,
      sessionDescription: 'US Equities Regular Hours (NYSE/NASDAQ Open)',
      isEquityMarketOpen: true,
      estTime,
      bufferMultiplier: 99985n,
      staleTickArbitragePriority: false,
      boost2HopBridge: false,
      quoteTtlMs: 30_000,
      microSlippageBufferBps: 0,
      expandPoolSearch: false,
      runConvexSplit: false,
      fastPathSingleVenue: true,
    };
  }

  // 2. Open/Close Volatility Auction Windows: Mon-Fri 09:25–09:45 ET & 15:50–16:05 ET
  if (
    (currentMinutes >= t0925 && currentMinutes < t0945) ||
    (currentMinutes >= t1550 && currentMinutes <= t1605)
  ) {
    return {
      marketRegime: 'OPEN_CLOSE_VOLATILITY',
      tickDriftBufferBps: 3.5,
      sessionDescription: 'Market Open/Close Volatility Auction Window',
      isEquityMarketOpen: currentMinutes >= 9 * 60 + 30 && currentMinutes < 16 * 60,
      estTime,
      bufferMultiplier: 99965n,
      staleTickArbitragePriority: true,
      boost2HopBridge: false,
      quoteTtlMs: 10_000,
      microSlippageBufferBps: 2,
      expandPoolSearch: true,
      runConvexSplit: true,
      fastPathSingleVenue: false,
    };
  }

  // 3. Extended Hours: Overnight & Pre-Market (16:05–09:25 ET)
  return {
    marketRegime: 'EXTENDED_HOURS',
    tickDriftBufferBps: 4.0,
    sessionDescription: 'Overnight / Pre-Market Extended Hours',
    isEquityMarketOpen: false,
    estTime,
    bufferMultiplier: 99960n,
    staleTickArbitragePriority: false,
    boost2HopBridge: true,
    quoteTtlMs: 30_000,
    microSlippageBufferBps: 0,
    expandPoolSearch: false,
    runConvexSplit: false,
    fastPathSingleVenue: true,
  };
}
