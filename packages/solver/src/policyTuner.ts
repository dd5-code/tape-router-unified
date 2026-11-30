export type MarketRegime = 'CALM' | 'VOLATILE' | 'DISLOCATION';

/**
 * Single Source of Truth for Tape Finance v2.7 Pricing Policy Constants.
 * All solver modules (types, quoter, optimizer, dislocation, triangleRouter, encoder, server)
 * MUST derive pricing parameters from PRICING_POLICY / ClosedLoopPolicyTuner.
 */
export const PRICING_POLICY = {
  // Lever 1: 50% / 50% Surplus Split (5000 bps protocol / 5000 bps user rebate)
  PROTOCOL_SURPLUS_SHARE_BPS: 5000n,
  USER_SURPLUS_SHARE_BPS: 5000n,
  BPS_DENOMINATOR: 10_000n,
  TENTHS_BPS_DENOMINATOR: 100_000n,
  HUNDREDTHS_BPS_DENOMINATOR: 1_000_000n,

  // Lever 2: Size-Tiered Surplus Trigger Floor
  WHALE_NOTIONAL_THRESHOLD_USD: 10_000,
  WHALE_TRIGGER_FLOOR_BPS: 1.0,    // 1.0 bp for usdNotional >= $10,000
  RETAIL_TRIGGER_FLOOR_BPS: 2.5,   // 2.5 bps for usdNotional < $10,000
  MIN_TRIGGER_FLOOR_BPS: 1.0,      // Contextual-bandit lower bound
  MAX_TRIGGER_FLOOR_BPS: 10.0,     // Contextual-bandit upper bound

  // Lever 3: Uncontested Quote Shading (1.5 bps spread capture when edgeBps > 3.0)
  UNCONTESTED_EDGE_THRESHOLD_BPS: 3.0,
  QUOTE_SHADING_BPS: 1.5,
  QUOTE_SHADING_TENTHS_BPS: 15n, // 1.5 bps out of 100,000

  // On-Chain Token Dust Floor ($0.01 USD equivalent)
  DUST_FLOOR_USD: 0.01,
} as const;

export interface AuctionOutcome {
  pair: string;
  regime: MarketRegime;
  wonAuction: boolean;
  realizedSurplusBps: number;
  quoteLatencyMs: number;
}

export interface TunedAuctionPolicy {
  surplusTriggerFloorBps: number;    // Bounded strictly in [1.0, 10.0]
  surplusTriggerTenthsBps: bigint;   // Trigger floor in 1e5 precision
  protocolSurplusShareBps: bigint;   // 5000n (50%)
  userSurplusShareBps: bigint;       // 5000n (50%)
  quoteShadingBps: number;           // 1.5 when uncontested (edgeBps > 3.0), else 0
  uncontestedEdgeThresholdBps: number; // 3.0 bps
  maxSplitLegs: number;              // Bounded in [2, 4]
  quoteTtlMs: number;                // Bounded in [8_000, 30_000]
  recentWinRatePct: number;
  sampleCount: number;
}

export interface QuotePricingInput {
  pair: string;
  regime?: MarketRegime;
  usdNotional: number;
  bestOut: bigint;
  runnerUpOut?: bigint;
  baselineOut: bigint;
  dustFloorUnits?: bigint;
}

export interface QuotePricingDecision {
  surplusTriggerFloorBps: number;
  protocolSurplusShareBps: bigint;
  edgeBps: number;
  shadingApplied: boolean;
  quoteShadingBps: number;
  shadingSpreadUnits: bigint;
  shadedQuotedOut: bigint;
  positiveSurplusUnits: bigint;
  surplusBps: number;
  surplusFeeTriggered: boolean;
  rawProtocolFeeUnits: bigint;
  dustWaived: boolean;
  protocolFeeUnits: bigint;
  userRebateUnits: bigint;
  netUserOut: bigint;
  totalProtocolCaptureUnits: bigint; // shadingSpreadUnits + protocolFeeUnits
}

/**
 * Closed-Loop Auction Policy Tuner & Unified v2.7 Pricing Engine.
 * Enforces:
 *   1. 50/50 protocol/user surplus split (5000 bps) with $0.01-equivalent dust floor
 *   2. Size-tiered trigger floor: 1.0 bp (>= $10k whale) vs. 2.5 bps (< $10k retail), bounded [1.0, 10.0]
 *   3. 1.5 bps uncontested quote shading when bestOut beats runnerUpOut by > 3.0 bps
 */
export class ClosedLoopPolicyTuner {
  private readonly history = new Map<string, AuctionOutcome[]>();
  private readonly windowSize: number;

  public static readonly PROTOCOL_SURPLUS_SHARE_BPS = PRICING_POLICY.PROTOCOL_SURPLUS_SHARE_BPS;
  public static readonly WHALE_TRIGGER_FLOOR_BPS = PRICING_POLICY.WHALE_TRIGGER_FLOOR_BPS;
  public static readonly RETAIL_TRIGGER_FLOOR_BPS = PRICING_POLICY.RETAIL_TRIGGER_FLOOR_BPS;
  public static readonly MIN_TRIGGER_FLOOR_BPS = PRICING_POLICY.MIN_TRIGGER_FLOOR_BPS;
  public static readonly MAX_TRIGGER_FLOOR_BPS = PRICING_POLICY.MAX_TRIGGER_FLOOR_BPS;
  public static readonly UNCONTESTED_EDGE_THRESHOLD_BPS = PRICING_POLICY.UNCONTESTED_EDGE_THRESHOLD_BPS;
  public static readonly QUOTE_SHADING_BPS = PRICING_POLICY.QUOTE_SHADING_BPS;

  constructor(windowSize = 200) {
    this.windowSize = windowSize;
  }

  public recordOutcome(outcome: AuctionOutcome): void {
    const key = outcome.pair.toUpperCase();
    const list = this.history.get(key) || [];
    list.push(outcome);
    if (list.length > this.windowSize) {
      list.shift();
    }
    this.history.set(key, list);
  }

  public getBaseTriggerFloorBps(usdNotional: number): number {
    return usdNotional >= PRICING_POLICY.WHALE_NOTIONAL_THRESHOLD_USD
      ? PRICING_POLICY.WHALE_TRIGGER_FLOOR_BPS
      : PRICING_POLICY.RETAIL_TRIGGER_FLOOR_BPS;
  }

  public getPolicy(
    pair: string,
    regime: MarketRegime = 'CALM',
    usdNotional = 1000
  ): TunedAuctionPolicy {
    const key = pair.toUpperCase();
    const list = this.history.get(key) || [];
    const sampleCount = list.length;
    const baseFloor = this.getBaseTriggerFloorBps(usdNotional);

    if (sampleCount < 10) {
      return {
        surplusTriggerFloorBps: baseFloor,
        surplusTriggerTenthsBps: BigInt(Math.round(baseFloor * 10)),
        protocolSurplusShareBps: PRICING_POLICY.PROTOCOL_SURPLUS_SHARE_BPS,
        userSurplusShareBps: PRICING_POLICY.USER_SURPLUS_SHARE_BPS,
        quoteShadingBps: PRICING_POLICY.QUOTE_SHADING_BPS,
        uncontestedEdgeThresholdBps: PRICING_POLICY.UNCONTESTED_EDGE_THRESHOLD_BPS,
        maxSplitLegs: regime === 'DISLOCATION' ? 4 : 3,
        quoteTtlMs: regime === 'CALM' ? 20_000 : 10_000,
        recentWinRatePct: 0,
        sampleCount,
      };
    }

    const wins = list.filter((o) => o.wonAuction).length;
    const winRatePct = (wins / sampleCount) * 100;

    // Contextual-bandit adjustment strictly bounded in [1.0, 10.0] bps
    let triggerFloor = baseFloor;
    if (winRatePct < 20) {
      triggerFloor = Math.max(PRICING_POLICY.MIN_TRIGGER_FLOOR_BPS, triggerFloor - 0.5);
    } else if (winRatePct > 60 && regime === 'DISLOCATION') {
      triggerFloor = Math.min(PRICING_POLICY.MAX_TRIGGER_FLOOR_BPS, triggerFloor + 1.0);
    }
    triggerFloor = Math.min(
      PRICING_POLICY.MAX_TRIGGER_FLOOR_BPS,
      Math.max(PRICING_POLICY.MIN_TRIGGER_FLOOR_BPS, triggerFloor)
    );

    const maxSplitLegs = regime === 'DISLOCATION' ? 4 : winRatePct < 25 ? 3 : 2;
    const quoteTtlMs = regime === 'CALM' ? 20_000 : regime === 'VOLATILE' ? 12_000 : 8_000;

    return {
      surplusTriggerFloorBps: Number(triggerFloor.toFixed(2)),
      surplusTriggerTenthsBps: BigInt(Math.round(triggerFloor * 10)),
      protocolSurplusShareBps: PRICING_POLICY.PROTOCOL_SURPLUS_SHARE_BPS,
      userSurplusShareBps: PRICING_POLICY.USER_SURPLUS_SHARE_BPS,
      quoteShadingBps: PRICING_POLICY.QUOTE_SHADING_BPS,
      uncontestedEdgeThresholdBps: PRICING_POLICY.UNCONTESTED_EDGE_THRESHOLD_BPS,
      maxSplitLegs,
      quoteTtlMs,
      recentWinRatePct: Number(winRatePct.toFixed(2)),
      sampleCount,
    };
  }

  /**
   * Evaluates all three v2.7 pricing policy levers atomically for a quote:
   *   1. Uncontested quote shading (1.5 bps when bestOut beats runnerUpOut by > 3.0 bps)
   *   2. Size-tiered trigger floor (1.0 bp >= $10k whale, 2.5 bps < $10k retail)
   *   3. Exact 50/50 split on triggered surplus above dustFloorUnits
   */
  public evaluateQuotePricing(input: QuotePricingInput): QuotePricingDecision {
    const policy = this.getPolicy(input.pair, input.regime ?? 'CALM', input.usdNotional);
    const dustFloor = input.dustFloorUnits ?? 0n;

    // 1. Uncontested Quote Shading check: only when runnerUpOut > 0 and edgeBps > 3.0
    let edgeBps = 0;
    let shadingApplied = false;
    let quoteShadingBps = 0;
    let shadingSpreadUnits = 0n;
    let shadedQuotedOut = input.bestOut;

    if (input.runnerUpOut !== undefined && input.runnerUpOut > 0n && input.bestOut > input.runnerUpOut) {
      edgeBps = Number(((input.bestOut - input.runnerUpOut) * 100_000n) / input.runnerUpOut) / 10;
      if (edgeBps > PRICING_POLICY.UNCONTESTED_EDGE_THRESHOLD_BPS) {
        const candidateSpread =
          (input.bestOut * PRICING_POLICY.QUOTE_SHADING_TENTHS_BPS) /
          PRICING_POLICY.TENTHS_BPS_DENOMINATOR;
        const candidateShaded = input.bestOut - candidateSpread;
        // Safety invariant: shadedQuotedOut MUST strictly beat runnerUpOut
        if (candidateShaded > input.runnerUpOut) {
          shadingApplied = true;
          quoteShadingBps = PRICING_POLICY.QUOTE_SHADING_BPS;
          shadingSpreadUnits = candidateSpread;
          shadedQuotedOut = candidateShaded;
        }
      }
    }

    // 2. Positive surplus vs baselineOut
    const positiveSurplusUnits =
      shadedQuotedOut > input.baselineOut ? shadedQuotedOut - input.baselineOut : 0n;
    const surplusBps =
      input.baselineOut > 0n
        ? Number((positiveSurplusUnits * 100_000n) / input.baselineOut) / 10
        : 0;

    // 3. Size-tiered trigger floor + 50/50 split + $0.01 dust floor
    const surplusFeeTriggered =
      input.baselineOut > 0n &&
      positiveSurplusUnits * PRICING_POLICY.TENTHS_BPS_DENOMINATOR >=
        input.baselineOut * policy.surplusTriggerTenthsBps;

    const rawProtocolFeeUnits = surplusFeeTriggered
      ? (positiveSurplusUnits * policy.protocolSurplusShareBps) / PRICING_POLICY.BPS_DENOMINATOR
      : 0n;

    const dustWaived = surplusFeeTriggered && rawProtocolFeeUnits <= dustFloor;
    const protocolFeeUnits = surplusFeeTriggered && !dustWaived ? rawProtocolFeeUnits : 0n;
    const userRebateUnits = positiveSurplusUnits - protocolFeeUnits;
    const netUserOut = shadedQuotedOut - protocolFeeUnits;

    return {
      surplusTriggerFloorBps: policy.surplusTriggerFloorBps,
      protocolSurplusShareBps: policy.protocolSurplusShareBps,
      edgeBps: Number(edgeBps.toFixed(2)),
      shadingApplied,
      quoteShadingBps,
      shadingSpreadUnits,
      shadedQuotedOut,
      positiveSurplusUnits,
      surplusBps: Number(surplusBps.toFixed(2)),
      surplusFeeTriggered,
      rawProtocolFeeUnits,
      dustWaived,
      protocolFeeUnits,
      userRebateUnits,
      netUserOut,
      totalProtocolCaptureUnits: shadingSpreadUnits + protocolFeeUnits,
    };
  }
}

export const globalPolicyTuner = new ClosedLoopPolicyTuner();
