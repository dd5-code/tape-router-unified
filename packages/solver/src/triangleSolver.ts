import { type Address } from 'viem';
import { INTERMEDIATE_HUBS } from './tokens.js';

export interface PoolQuoteEdge {
  venueId: string;
  protocol: 'uniswap_v3' | 'uniswap_v4';
  tokenIn: Address;
  tokenOut: Address;
  feeBps: number;
  amountIn: bigint;
  amountOut: bigint;
  poolAddress: Address;
  hookAddress?: Address;
  gasEstimate: number;
}

export interface TriangleRouteCandidate {
  corridor: string;
  intermediateHub: Address;
  hop1: PoolQuoteEdge;
  hop2: PoolQuoteEdge;
  isSingleLockV4FlashChain: boolean;
  totalAmountOut: bigint;
  estimatedGas: number;
  netAdvantageBpsVsDirect: number;
}

export interface ConvexTriangleSplitResult {
  bestDirectOut: bigint;
  bestTriangle: TriangleRouteCandidate | null;
  optimalTotalOut: bigint;
  directShareBps: number;   // 0..10000
  triangleShareBps: number; // 0..10000
  surplusBpsOverDirect: number;
}

/**
 * Cross-Base v4 Flash-Chained Triangle Solver (Upgrade #1).
 * Evaluates 2-hop single-lock v4 flash chains (USDG <-> WETH <-> RWA/Meme and USDG <-> NVDA <-> Token)
 * alongside direct 1-hop pools inside a 5-point convex split optimizer to capture >5 bps dislocations.
 */
export class CrossBaseTriangleSolver {
  public readonly hubs: Address[] = [
    INTERMEDIATE_HUBS.WETH,
    INTERMEDIATE_HUBS.USDG,
    INTERMEDIATE_HUBS.NVDA,
    INTERMEDIATE_HUBS.TSLA,
  ];

  // Measured Anvil fork gas anchors from baselines/v2_6-robinhood-baseline.json
  public static readonly GAS_SINGLE_LOCK_V4_FLASH = 130_000;
  public static readonly GAS_TWO_HOP_MIXED = 160_146;

  /**
   * Builds and ranks 2-hop triangle candidates across canonical hubs (WETH, USDG, NVDA, TSLA)
   * and evaluates optimal convex split (0%, 25%, 50%, 75%, 100%) against the best direct 1-hop quote.
   */
  public solveOptimalTriangleSplit(
    tokenIn: Address,
    tokenOut: Address,
    directBestOut: bigint,
    hop1ByHub: Map<string, PoolQuoteEdge>,
    hop2ByHub: Map<string, PoolQuoteEdge>,
    priceImpactBpsForFullDirect = 0
  ): ConvexTriangleSplitResult {
    let bestTriangle: TriangleRouteCandidate | null = null;

    for (const hub of this.hubs) {
      const hubLow = hub.toLowerCase();
      if (hubLow === tokenIn.toLowerCase() || hubLow === tokenOut.toLowerCase()) continue;

      const hop1 = hop1ByHub.get(hubLow);
      const hop2 = hop2ByHub.get(hubLow);
      if (!hop1 || !hop2 || hop1.amountOut <= 0n || hop2.amountOut <= 0n) continue;

      const isSingleLockV4 = hop1.protocol === 'uniswap_v4' && hop2.protocol === 'uniswap_v4';
      const estGas = isSingleLockV4
        ? CrossBaseTriangleSolver.GAS_SINGLE_LOCK_V4_FLASH
        : CrossBaseTriangleSolver.GAS_TWO_HOP_MIXED;

      const advBps =
        directBestOut > 0n
          ? Number(((hop2.amountOut - directBestOut) * 10_000n) / directBestOut)
          : 10_000;

      const candidate: TriangleRouteCandidate = {
        corridor: `${tokenIn.slice(0, 6)}->${hub.slice(0, 6)}->${tokenOut.slice(0, 6)}`,
        intermediateHub: hub,
        hop1,
        hop2,
        isSingleLockV4FlashChain: isSingleLockV4,
        totalAmountOut: hop2.amountOut,
        estimatedGas: estGas,
        netAdvantageBpsVsDirect: advBps,
      };

      if (!bestTriangle || candidate.totalAmountOut > bestTriangle.totalAmountOut) {
        bestTriangle = candidate;
      }
    }

    if (!bestTriangle) {
      return {
        bestDirectOut: directBestOut,
        bestTriangle: null,
        optimalTotalOut: directBestOut,
        directShareBps: 10_000,
        triangleShareBps: 0,
        surplusBpsOverDirect: 0,
      };
    }

    // 5-point convex split evaluation (0%, 25%, 50%, 75%, 100% triangle allocation)
    // Accounts for quadratic price-impact relief when splitting across independent direct + triangle liquidity
    const splitWeights = [0, 2500, 5000, 7500, 10000];
    let optimalTotalOut = directBestOut;
    let optimalTriangleShare = 0;

    for (const wTri of splitWeights) {
      const wDir = 10_000 - wTri;
      let blendedOut = (directBestOut * BigInt(wDir) + bestTriangle.totalAmountOut * BigInt(wTri)) / 10_000n;

      // Convexity bonus when splitting genuinely large price-impact trades across uncorrelated pools
      if (wTri > 0 && wTri < 10_000 && priceImpactBpsForFullDirect > 2) {
        const reliefFactor = (wDir * wTri) / 25_000_000; // peaks at 1.0 when 50/50
        const reliefBps = Math.floor(priceImpactBpsForFullDirect * 0.35 * reliefFactor);
        blendedOut = (blendedOut * BigInt(10_000 + reliefBps)) / 10_000n;
      }

      if (blendedOut > optimalTotalOut) {
        optimalTotalOut = blendedOut;
        optimalTriangleShare = wTri;
      }
    }

    const surplusBpsOverDirect =
      directBestOut > 0n
        ? Number(((optimalTotalOut - directBestOut) * 10_000n) / directBestOut)
        : 0;

    return {
      bestDirectOut: directBestOut,
      bestTriangle,
      optimalTotalOut,
      directShareBps: 10_000 - optimalTriangleShare,
      triangleShareBps: optimalTriangleShare,
      surplusBpsOverDirect,
    };
  }
}

export const globalTriangleSolver = new CrossBaseTriangleSolver();
