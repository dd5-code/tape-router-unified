import type { Address, Hex } from 'viem';

export interface TapeClientConfig {
  /** Tape Finance Solver API URL (default: http://localhost:3000) */
  apiUrl?: string;
  /** Partner treasury address to receive 50% kickback (optional) */
  partnerTreasury?: Address;
  /** Robinhood Chain RPC URL for fallback queries (default: https://rpc.mainnet.chain.robinhood.com) */
  rpcUrl?: string;
  /** Timeout in ms before falling back to direct single-pool execution (default: 500ms) */
  timeoutMs?: number;
  /** Custom TapeRouter address override */
  routerAddress?: Address;
}

export interface GetQuoteParams {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint | string;
  slippageBps?: number; // e.g. 50 = 0.5%
  userAddress: Address;
  partnerTreasury?: Address;
}

export interface TapeQuote {
  routeSplit: string;
  baselineOut: bigint;
  grossOut: bigint;
  netUserOut: bigint;
  grossSavingsBps: number;
  netSavingsBps: number;
  totalFee: bigint;
  partnerFee: bigint;
  tapeFee: bigint;
  routerAddress: Address;
  calldata: Hex;
  value: bigint;
  executionTimeMs: number;
  isFallback: boolean;
  priceImpactPct: number;
  isHighPriceImpact: boolean;
  recommendedMaxClipUsd: number;
  estimatedGas?: bigint;
  estimatedGasCostUsd?: number;
  routeSummary?: string;
  toAmount?: bigint;
  fromAmount?: bigint;
  tx?: SwapTransaction;

  // v2.2 Market Regime Analytics
  marketRegime?: 'REGULAR_HOURS' | 'OPEN_CLOSE_VOLATILITY' | 'EXTENDED_HOURS';
  tickDriftBufferBps?: number;
}

export interface SwapTransaction {
  to: Address;
  data: Hex;
  value: bigint;
}

export interface BasketLegAllocation {
  toToken: string; // symbol or 0x address
  weightBps: number; // e.g. 5000 = 50%
}

export interface GetBasketQuoteParams {
  fromToken: string;
  amountIn: bigint | string;
  allocations: BasketLegAllocation[];
  userAddress: Address;
  partnerTreasury?: Address;
  slippageBps?: number;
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

export interface BasketQuote {
  fromToken: Address;
  fromAmount: string;
  totalWeightBps: number;
  legs: BasketLegQuote[];
  routerAddress: Address;
  marketRegime: 'REGULAR_HOURS' | 'OPEN_CLOSE_VOLATILITY' | 'EXTENDED_HOURS';
  tickDriftBufferBps: number;
  estimatedGas: string;
  estimatedGasCostUsd: number;
  tx: SwapTransaction;
  executionTimeMs: number;
}
