import type { Address, Hex } from 'viem';
import { PRICING_POLICY } from './policyTuner.js';

export const ROBINHOOD_CHAIN_ID = 4663;

const basketSurplusSharePct = process.env.BASKET_SURPLUS_SHARE_PCT ? Number(process.env.BASKET_SURPLUS_SHARE_PCT) : 50;
const minSplitNotional = process.env.MIN_SPLIT_NOTIONAL_USD ? Number(process.env.MIN_SPLIT_NOTIONAL_USD) : 250;

export const ECONOMIC_CONSTANTS = {
  MIN_SPLIT_USD: minSplitNotional,          // Swaps < $250 fast path single-venue
  MIN_SPLIT_NOTIONAL_USD: minSplitNotional, // Multi-pool splits only enabled when notional >= $250
  SPLIT_INTERMEDIATE_NOTIONAL_USD: 1500,    // Intermediate bridge split when notional >= $1,500
  WHALE_NOTIONAL_THRESHOLD_USD: PRICING_POLICY.WHALE_NOTIONAL_THRESHOLD_USD,
  WHALE_TRIGGER_FLOOR_BPS: PRICING_POLICY.WHALE_TRIGGER_FLOOR_BPS,     // 1.0 bp for >= $10,000
  RETAIL_TRIGGER_FLOOR_BPS: PRICING_POLICY.RETAIL_TRIGGER_FLOOR_BPS,   // 2.5 bps for < $10,000
  TRIGGER_FLOOR_BPS: PRICING_POLICY.RETAIL_TRIGGER_FLOOR_BPS,          // Default retail tier (overridden by policyTuner for whales)
  TRIGGER_FLOOR_TENTHS_BPS: BigInt(Math.round(PRICING_POLICY.RETAIL_TRIGGER_FLOOR_BPS * 10)),
  WHALE_TRIGGER_FLOOR_TENTHS_BPS: BigInt(Math.round(PRICING_POLICY.WHALE_TRIGGER_FLOOR_BPS * 10)),
  SURPLUS_SHARE_BPS: PRICING_POLICY.PROTOCOL_SURPLUS_SHARE_BPS,        // 50.00% protocol / 50.00% user rebate
  BASKET_SURPLUS_SHARE_BPS: BigInt(Math.round(basketSurplusSharePct * 100)),
  QUOTE_SHADING_BPS: PRICING_POLICY.QUOTE_SHADING_BPS,                 // 1.5 bps uncontested quote shading
  UNCONTESTED_EDGE_THRESHOLD_BPS: PRICING_POLICY.UNCONTESTED_EDGE_THRESHOLD_BPS, // > 3.0 bps edge threshold
  MAX_NOTIONAL_FEE_CAP_BPS: 25n,            // 25 bps of baseline trade notional cap
  MAX_FEE_CAP_BPS: 25n,                     // 25 bps of baseline trade notional cap
  BPS_DENOMINATOR: PRICING_POLICY.BPS_DENOMINATOR,
  TENTHS_BPS_DENOMINATOR: PRICING_POLICY.TENTHS_BPS_DENOMINATOR,
  GAS_OVERHEAD_USD: 0.0076,                 // Incremental gas deduction (~120k gas at 0.02 gwei on Robinhood Chain)
  MIN_ACTIVE_LIQUIDITY_USD: 10000,          // Minimum active tick liquidity ($10,000)
} as const;

export type DexProtocol = 'uniswap_v4' | 'uniswap_v3' | 'metric_v1' | 'aerodrome_slipstream' | 'rialto_prop_amm';

export interface RouteAllocation {
  venue: string;
  protocol: DexProtocol;
  targetAddress: Address;
  percentage: number; // e.g. 60 for 60%
  amountIn: bigint;
  expectedOut: bigint;
  callData: Hex;
}

export interface SplitQuote {
  tierA: number;
  tierB: number;
  pctA: number;
  pctB: number;
  amountInA: bigint;
  amountInB: bigint;
  quotedOutA: bigint;
  quotedOutB: bigint;
  totalOut: bigint;
}

export interface VenueQuote {
  venueName: string;
  protocol: DexProtocol;
  targetAddress: Address;
  feeTier?: number;
  tickSpacing?: number;
  hooks?: Address;
  hookData?: Hex;
  amountIn: bigint;
  amountOut: bigint;
  gasEstimate: bigint;
  priceImpactBps: number;
  isTwoHop?: boolean;
  bridgeToken?: string;
  bridgeTokenAddress?: Address;
  leg1Out?: bigint;
  leg1Fee?: number;
  leg2Fee?: number;
  isCompositeSplit?: boolean;
  leg1Allocations?: RouteAllocation[];
  leg2Allocation?: RouteAllocation;
}

export interface TapeRouteStep {
  actionOpcode?: number;
  target: Address;
  approvalToken: Address;
  approvalAmount: bigint;
  callData: Hex;
}

export interface TapeRouterSwapParams {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  minBaselineOut: bigint;
  minUserOut: bigint;
  quotedUserOut?: bigint;
  partnerTreasury: Address;
  routes: TapeRouteStep[];
  nonce?: bigint;
  deadline?: bigint;
  quoteSignature?: Hex;
}

export interface MetaAggregatorTx {
  to: Address;
  data: Hex;
  value: string;
}

export interface QuoteRequest {
  tokenIn?: Address | string;
  tokenOut?: Address | string;
  amountIn?: string | bigint;
  fromToken?: Address | string;
  toToken?: Address | string;
  fromAmount?: string | bigint;
  slippageBps?: number;
  slippage?: number;
  caller?: Address;
  userAddress?: Address;
  recipient?: Address;
  partnerTreasury?: Address;
  partnerFeeBps?: number;
  referrer?: Address;
  affiliate?: Address;
  nonce?: bigint | number | string;
  deadline?: bigint | number;
  useUnified?: boolean;
}

export interface QuoteResponse {
  // Standard Meta-Aggregator fields (LI.FI, KyberSwap, Nordstern, DefiLlama, Oku)
  fromToken: Address;
  toToken: Address;
  fromAmount: string;
  toAmount: string;
  expectedOut: string;
  minBaselineOut: string;
  minUserOut: string;
  estimatedGas: string;
  priceImpactPct: number;
  routeSummary: string;
  routeBreakdown: RouteAllocation[];
  tx: MetaAggregatorTx;

  // Meta-aggregator execution routing & identity
  caller: Address;
  recipient: Address;
  wrapRequired: boolean;
  unwrapRequired?: boolean;
  nonce: string;
  deadline: string;
  quoteSignature: Hex;

  // Tape Specific Breakdown & Analytics
  routeSplit: string;
  baselineOut: string;
  grossOut: string;
  netUserOut: string;
  grossSavingsBps: number;
  netSavingsBps: number;
  totalFee: string;
  partnerFee: string;
  partnerFeeBps?: number;
  tapeFee: string;
  routerAddress: Address;
  calldata: Hex;
  unifiedPlan?: Hex;
  unifiedSignature?: Hex;
  value: string;
  executionTimeMs: number;
  isHighPriceImpact: boolean;
  recommendedMaxClipUsd: number;
  estimatedGasCostUsd?: number;
  allocations?: RouteAllocation[];
  routeSteps?: TapeRouteStep[];
  routes?: TapeRouteStep[];

  // Routing topology
  routeType?: 'single_pool' | 'single_pair_split' | 'multi_hop_triangle';
  hops?: number;

  // v2.2 & v2.5 Regime & Drift Analytics
  marketRegime?: 'REGULAR_HOURS' | 'OPEN_CLOSE_VOLATILITY' | 'EXTENDED_HOURS' | 'CALM' | 'ACTIVE_DISLOCATION' | 'HIGH_VOLATILITY';
  eventRegime?: 'CALM' | 'ACTIVE_DISLOCATION' | 'HIGH_VOLATILITY';
  tickDriftBufferBps?: number;
  venueDivergenceBps?: number;
  tickMoveBps60s?: number;
  swapCount60s?: number;
  volumeUsd60s?: number;
  quoteRps30s?: number;
}

export interface BasketLegAllocation {
  toToken: string; // symbol or 0x address
  weightBps: number; // e.g. 5000 = 50%
}

export interface BasketQuoteRequest {
  fromToken: string;
  amountIn: string | bigint;
  userAddress: Address;
  allocations: BasketLegAllocation[];
  slippageBps?: number;
  partnerTreasury?: Address;
  caller?: Address;
  nonce?: bigint | number | string;
  deadline?: bigint | number;
}

export interface BasketLegQuote {
  toToken: Address;
  symbol: string;
  weightBps: number;
  amountIn: string;
  expectedOut: string;
  minUserOut: string;
  routeSplit: string;
  priceImpactPct: number;
}

export interface BasketInputParam {
  tokenIn: Address;
  amountIn: bigint;
}

export interface BasketLegParam {
  tokenOut: Address;
  minBaselineOut: bigint;
  minUserOut: bigint;
}

export interface TapeRouterRebalanceBasketParams {
  inputs: BasketInputParam[];
  legs: BasketLegParam[];
  partnerTreasury: Address;
  partnerFeeBps?: bigint | number;
  routes: TapeRouteStep[];
  nonce?: bigint;
  deadline?: bigint;
  quoteSignature?: Hex;
}

export interface BasketInputItem {
  token: Address | string;
  amountIn: string | bigint;
}

export interface BasketOutputItem {
  token: Address | string;
  targetWeightBps?: number;
  minAmountOut?: string | bigint;
}

export interface PortfolioBasketRequest {
  inputs: BasketInputItem[];
  outputs: BasketOutputItem[];
  sender?: Address;
  caller?: Address;
  userAddress?: Address;
  recipient?: Address;
  slippageBps?: number;
  partnerFeeBps?: number;
  partnerTreasury?: Address;
  nonce?: bigint | number | string;
  deadline?: bigint | number;
}

export interface NetDeltaLeg {
  token: Address;
  symbol: string;
  action: 'SELL' | 'BUY' | 'HOLD';
  inputAmount: string;
  targetAmount: string;
  netDeltaAmount: string;
  untouchedAmount: string;
  tradeValueUsd: number;
}

export interface PortfolioBasketResponse {
  inputs: BasketInputItem[];
  outputs: BasketOutputItem[];
  netDeltas: NetDeltaLeg[];
  grossInputUsd: number;
  compressedSwapUsd: number;
  volumeSavedPct: number;
  estimatedAmmFeeSavedUsd: number;
  protocolFeeBps: number;
  protocolFeeUsd: number;
  partnerFeeBps: number;
  partnerFeeUsd: number;
  legs: BasketLegQuote[];
  routes: TapeRouteStep[];
  routeSteps: TapeRouteStep[];
  estimatedGas: string;
  estimatedGasCostUsd: number;
  tx: MetaAggregatorTx;
  calldata: Hex;
  routerAddress: Address;
  caller: Address;
  recipient: Address;
  nonce: string;
  deadline: string;
  quoteSignature: Hex;
  executionTimeMs: number;
}

export interface BasketQuoteResponse {
  fromToken: Address;
  fromAmount: string;
  totalWeightBps: number;
  legs: BasketLegQuote[];
  routerAddress: Address;
  marketRegime: 'REGULAR_HOURS' | 'OPEN_CLOSE_VOLATILITY' | 'EXTENDED_HOURS' | 'CALM' | 'ACTIVE_DISLOCATION' | 'HIGH_VOLATILITY';
  eventRegime?: 'CALM' | 'ACTIVE_DISLOCATION' | 'HIGH_VOLATILITY';
  tickDriftBufferBps: number;
  estimatedGas: string;
  estimatedGasCostUsd: number;
  tx: MetaAggregatorTx;
  executionTimeMs: number;
}

export interface HealthResponse {
  status: 'ok';
  chainId: number;
  rpcConnected: boolean;
  blockNumber: string;
  quoteSigner?: Address;
  onChainQuoteSigner?: Address;
  quoteSignerVerified?: boolean;
  routerAddress?: Address;
  discoveredV4Pools?: number;
  discoveredV4HookedPools?: number;
  oracleStatus?: {
    ethPriceUsd?: number;
    source?: string;
    multicall3Enabled: boolean;
  };
  timestamp: string;
  uptimeSeconds: number;
}
