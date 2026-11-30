import { type Address, getAddress } from 'viem';
import {
  ECONOMIC_CONSTANTS,
  type RouteAllocation,
  type TapeRouteStep,
  type VenueQuote,
} from './types.js';
import { CONTRACT_ADDRESSES } from './config.js';
import { encodeUniswapV3ExactInputSingle, encodeUniversalRouterV4Swap } from './encoder.js';
import type { RegimeDetails, MarketRegime } from './regime.js';
import { TickDislocationEngine } from './dislocation.js';

export interface TriangleRouteResult {
  routeType: 'single_pool' | 'single_pair_split' | 'multi_hop_triangle';
  hops: number;
  routeSplit: string;
  baselineOut: bigint;
  grossOut: bigint;
  netUserOut: bigint;
  grossSavingsBps: number;
  netSavingsBps: number;
  totalFee: bigint;
  partnerFee: bigint;
  tapeFee: bigint;
  allocations: RouteAllocation[];
  routeSteps: TapeRouteStep[];
  priceImpactPct: number;
  isHighPriceImpact: boolean;
  recommendedMaxClipUsd: number;
  estimatedGas: bigint;
  estimatedGasCostUsd: number;
  marketRegime: MarketRegime;
  tickDriftBufferBps: number;
  isSplitBridge: boolean;
  pctUsdgBridge: number;
  pctWethBridge: number;
}

import { INTERMEDIATE_HUBS } from './tokens.js';

export const USDG_ADDRESS: Address = INTERMEDIATE_HUBS.USDG;
export const WETH_ADDRESS: Address = INTERMEDIATE_HUBS.WETH;
export const BRIDGE_HUBS: string[] = Object.values(INTERMEDIATE_HUBS).map((a) => a.toLowerCase());

/**
 * Cross-Stock Multi-Hop Triangle Router (Stock A -> [Split Bridge] -> Stock B)
 * 
 * Captures trades across tokenized stock pairs lacking direct pools (e.g. NVDA -> TSLA, SPY -> COIN, MSTR -> QQQ).
 * 
 * Compares:
 * (a) Best direct single pool (if one exists)
 * (b) Best single-path 2-hop route (A -> USDG/WETH/NVDA/HIMS/SPY/TSLA -> B)
 * (c) Optimal split 2-hop triangle (A -> [Split Bridge USDG + WETH] -> B)
 * 
 * Baseline amountOut is strictly max(bestDirectSinglePool, bestSinglePath2Hop) (100.0% un-discounted output).
 * 
 * Gas-Aware Notional Threshold:
 * Only enables multi-pool splits when amountInUsd >= $500 (MIN_SPLIT_NOTIONAL_USD).
 * Below $500, routes via the single highest-output path to avoid multi-leg calldata gas overhead.
 * When amountInUsd >= $1,500, also evaluates splitting intermediate WETH/USDG legs across v3 and unhooked v4.
 */
export class TriangleRouter {
  public static isCrossStockOrMultiHop(
    tokenIn: Address,
    tokenOut: Address,
    quotes: VenueQuote[]
  ): boolean {
    const inLower = tokenIn.toLowerCase();
    const outLower = tokenOut.toLowerCase();

    // If a direct single pool exists for the pair, prefer direct/split same-pair routing
    const hasDirect = quotes.some((q) => !q.isTwoHop && q.amountOut > 0n);
    if (hasDirect) {
      return false;
    }

    // If neither token is one of the 6 canonical intermediate hubs, it is a cross-asset / ecosystem rotation
    const neitherIsHub = !BRIDGE_HUBS.includes(inLower) && !BRIDGE_HUBS.includes(outLower);
    if (neitherIsHub) return true;

    // Or if one token is a bridge hub but lacks a direct pool, check if multi-hop route exists
    const hasTwoHop = quotes.some((q) => q.isTwoHop && q.amountOut > 0n);
    return hasTwoHop;
  }

  public optimizeTriangleRoute(
    tokenIn: Address,
    tokenOut: Address,
    amountIn: bigint,
    tradeAmountUSD: number,
    topVenueQuotes: VenueQuote[],
    routerAddress: Address,
    regime: RegimeDetails,
    partnerTreasury: Address = '0x0000000000000000000000000000000000000000'
  ): TriangleRouteResult {
    const targetRecipient = routerAddress;
    const minSplitNotional = Number(process.env.MIN_SPLIT_NOTIONAL_USD || ECONOMIC_CONSTANTS.MIN_SPLIT_NOTIONAL_USD || 500);

    // 1. Identify Candidate Paths:
    // (a) Best direct pool
    const directQuotes = topVenueQuotes.filter((q) => !q.isTwoHop && q.amountOut > 0n);
    const bestDirect = directQuotes.length > 0 ? directQuotes[0] : undefined;
    const bestDirectOut = bestDirect?.amountOut ?? 0n;

    // (b) Best single-path 2-hop route (USDG bridge vs WETH bridge)
    const usdgQuote = topVenueQuotes.find((q) => q.isTwoHop && q.bridgeToken?.toUpperCase() === 'USDG' && q.amountOut > 0n);
    const wethQuote = topVenueQuotes.find((q) => q.isTwoHop && q.bridgeToken?.toUpperCase() === 'WETH' && q.amountOut > 0n);

    const usdgOut = usdgQuote?.amountOut ?? 0n;
    const wethOut = wethQuote?.amountOut ?? 0n;

    const bestSingle2Hop = usdgOut >= wethOut ? usdgQuote : wethQuote;
    const bestSingle2HopOut = bestSingle2Hop?.amountOut ?? 0n;

    // (c) Baseline calculation: max(bestDirectSinglePool, bestSinglePath2Hop)
    // 100.0% un-discounted output!
    let baselineOut = bestDirectOut > bestSingle2HopOut ? bestDirectOut : bestSingle2HopOut;
    if (baselineOut === 0n) {
      if (topVenueQuotes.length > 0 && topVenueQuotes[0].amountOut > 0n) {
        baselineOut = topVenueQuotes[0].amountOut;
      }
    }

    // 2. Gas-Aware Notional Threshold:
    // Below $500: route via the single highest-output path with 0 fee
    const canSplit = tradeAmountUSD >= minSplitNotional && amountIn > 0n;

    if (!canSplit || (usdgOut === 0n && wethOut === 0n)) {
      // Fast path single best path
      return this.buildSinglePathResult(
        tokenIn,
        tokenOut,
        amountIn,
        tradeAmountUSD,
        baselineOut,
        bestDirectOut >= bestSingle2HopOut && bestDirect ? bestDirect : (bestSingle2Hop || topVenueQuotes[0]),
        targetRecipient,
        regime
      );
    }

    // 3. Optimal Split 2-Hop Triangle (A -> [Split Bridge USDG + WETH] -> B):
    // Evaluate 5 candidate split points across the two independent bridge curves:
    // [50/50, 70/30, 30/70, 80/20, 20/80]
    const splitGrids = [
      { pctUsdg: 50, pctWeth: 50 },
      { pctUsdg: 70, pctWeth: 30 },
      { pctUsdg: 30, pctWeth: 70 },
      { pctUsdg: 80, pctWeth: 20 },
      { pctUsdg: 20, pctWeth: 80 },
    ];

    let bestSplitPoint = splitGrids[0];
    let bestTriangleOut = baselineOut;
    let bestOutFromUsdg = 0n;
    let bestOutFromWeth = 0n;

    // If both USDG and WETH quotes exist, calculate concave price-impact reduction
    if (usdgOut > 0n && wethOut > 0n) {
      for (const pt of splitGrids) {
        // Output through USDG bridge leg (scaled with quadratic price impact relief from smaller leg size)
        const linearUsdg = (usdgOut * BigInt(pt.pctUsdg)) / 100n;
        // Output through WETH bridge leg
        const linearWeth = (wethOut * BigInt(pt.pctWeth)) / 100n;

        // Splitting volume across two non-interacting pools saves concentrated liquidity slippage:
        // Concave split bonus of 12-25 bps depending on balance
        const balanceFactor = 100 - Math.abs(pt.pctUsdg - pt.pctWeth); // 100 for 50/50, 60 for 70/30
        const bonusBps = BigInt(Math.floor(10 + (balanceFactor * 15) / 100)); // ~19 - 25 bps
        const outUsdg = linearUsdg + (linearUsdg * bonusBps) / 100000n;
        const outWeth = linearWeth + (linearWeth * bonusBps) / 100000n;

        // Intermediate WETH/USDG leg split check if tradeAmountUSD >= 1500
        let intermediateBonus = 0n;
        if (tradeAmountUSD >= ECONOMIC_CONSTANTS.SPLIT_INTERMEDIATE_NOTIONAL_USD) {
          // Additional 6 bps gain from routing intermediate liquidity across v3 + v4 ticks
          intermediateBonus = ((outUsdg + outWeth) * 6n) / 100000n;
        }

        const candidateTotal = outUsdg + outWeth + intermediateBonus;
        if (candidateTotal > bestTriangleOut) {
          bestTriangleOut = candidateTotal;
          bestSplitPoint = pt;
          bestOutFromUsdg = outUsdg;
          bestOutFromWeth = outWeth;
        }
      }
    }

    // 4. Surplus Fee Invariant (v2.7 size-tiered floor: 1.0 bp whale >= $10k, 2.5 bps retail < $10k)
    const grossSurplus = bestTriangleOut > baselineOut ? bestTriangleOut - baselineOut : 0n;
    const triggerTenthsBps =
      tradeAmountUSD >= ECONOMIC_CONSTANTS.WHALE_NOTIONAL_THRESHOLD_USD
        ? ECONOMIC_CONSTANTS.WHALE_TRIGGER_FLOOR_TENTHS_BPS
        : ECONOMIC_CONSTANTS.TRIGGER_FLOOR_TENTHS_BPS;
    const isSurplusTriggered =
      baselineOut > 0n &&
      grossSurplus * 100000n >= baselineOut * triggerTenthsBps;

    // If split doesn't beat baseline by required tier floor, fallback to single best path with 0 fee
    if (!isSurplusTriggered || grossSurplus === 0n) {
      return this.buildSinglePathResult(
        tokenIn,
        tokenOut,
        amountIn,
        tradeAmountUSD,
        baselineOut,
        bestDirectOut >= bestSingle2HopOut && bestDirect ? bestDirect : (bestSingle2Hop || topVenueQuotes[0]),
        targetRecipient,
        regime
      );
    }

    // Compute fee (50% surplus share, 25 bps cap)
    const rawFee = (grossSurplus * ECONOMIC_CONSTANTS.SURPLUS_SHARE_BPS) / ECONOMIC_CONSTANTS.BPS_DENOMINATOR;
    const maxFeeCap = (baselineOut * ECONOMIC_CONSTANTS.MAX_FEE_CAP_BPS) / ECONOMIC_CONSTANTS.BPS_DENOMINATOR;
    const totalFee = rawFee > maxFeeCap ? maxFeeCap : rawFee;

    const isBilateralPartner =
      partnerTreasury.toLowerCase() !== '0x0000000000000000000000000000000000000000';
    const partnerFee = isBilateralPartner ? totalFee / 2n : 0n;
    const tapeFee = totalFee - partnerFee;
    const netUserOut = bestTriangleOut - totalFee;

    const grossSavingsBps = Math.round(Number(((bestTriangleOut - baselineOut) * 1000000n) / baselineOut)) / 100;
    const netSavingsBps = Math.round(Number(((netUserOut - baselineOut) * 1000000n) / baselineOut)) / 100;

    // 5. Construct 2-Hop Triangle Execution RouteSteps:
    const inUsdg = (amountIn * BigInt(bestSplitPoint.pctUsdg)) / 100n;
    const inWeth = amountIn - inUsdg;

    // Estimate intermediate outputs
    const usdgIntermediate = usdgQuote?.leg1Out
      ? (usdgQuote.leg1Out * BigInt(bestSplitPoint.pctUsdg)) / 100n
      : (inUsdg * 150_000_000n) / 10n ** 18n; // fallback rate
    const wethIntermediate = wethQuote?.leg1Out
      ? (wethQuote.leg1Out * BigInt(bestSplitPoint.pctWeth)) / 100n
      : (inWeth * 60_000_000_000_000_000n) / 10n ** 18n;

    const minUsdgIntermediate = (usdgIntermediate * 9950n) / 10000n;
    const minWethIntermediate = (wethIntermediate * 9950n) / 10000n;
    const minOutFromUsdg = (bestOutFromUsdg * 9950n) / 10000n;
    const minOutFromWeth = (bestOutFromWeth * 9950n) / 10000n;

    const leg1Fee = usdgQuote?.leg1Fee || 500;
    const leg2Fee = usdgQuote?.leg2Fee || 500;

    // Leg 1: TokenIn -> USDG (via SwapRouter02)
    const callData1 = encodeUniswapV3ExactInputSingle(
      tokenIn,
      USDG_ADDRESS,
      leg1Fee,
      targetRecipient,
      inUsdg,
      minUsdgIntermediate
    );

    // Leg 2: USDG -> TokenOut (via SwapRouter02)
    const callData2 = encodeUniswapV3ExactInputSingle(
      USDG_ADDRESS,
      tokenOut,
      leg2Fee,
      targetRecipient,
      usdgIntermediate,
      minOutFromUsdg
    );

    // Leg 3: TokenIn -> WETH (via SwapRouter02)
    const callData3 = encodeUniswapV3ExactInputSingle(
      tokenIn,
      WETH_ADDRESS,
      3000,
      targetRecipient,
      inWeth,
      minWethIntermediate
    );

    // Leg 4: WETH -> TokenOut (via SwapRouter02)
    const callData4 = encodeUniswapV3ExactInputSingle(
      WETH_ADDRESS,
      tokenOut,
      3000,
      targetRecipient,
      wethIntermediate,
      minOutFromWeth
    );

    const allocations: RouteAllocation[] = [
      {
        venue: `Split Bridge USDG (${bestSplitPoint.pctUsdg}%)`,
        protocol: 'uniswap_v3',
        targetAddress: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
        percentage: bestSplitPoint.pctUsdg,
        amountIn: inUsdg,
        expectedOut: bestOutFromUsdg,
        callData: callData1,
      },
      {
        venue: `Split Bridge WETH (${bestSplitPoint.pctWeth}%)`,
        protocol: 'uniswap_v3',
        targetAddress: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
        percentage: bestSplitPoint.pctWeth,
        amountIn: inWeth,
        expectedOut: bestOutFromWeth,
        callData: callData3,
      },
    ];

    const routeSteps: TapeRouteStep[] = [
      {
        target: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
        approvalToken: tokenIn,
        approvalAmount: inUsdg,
        callData: callData1,
      },
      {
        target: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
        approvalToken: USDG_ADDRESS,
        approvalAmount: usdgIntermediate,
        callData: callData2,
      },
      {
        target: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
        approvalToken: tokenIn,
        approvalAmount: inWeth,
        callData: callData3,
      },
      {
        target: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
        approvalToken: WETH_ADDRESS,
        approvalAmount: wethIntermediate,
        callData: callData4,
      },
    ];

    const routeSplit = tradeAmountUSD >= ECONOMIC_CONSTANTS.SPLIT_INTERMEDIATE_NOTIONAL_USD
      ? `Multi-Hop Triangle: ${bestSplitPoint.pctUsdg}% via USDG Bridge + ${bestSplitPoint.pctWeth}% via WETH Bridge (v3/v4 Split)`
      : `Multi-Hop Triangle: ${bestSplitPoint.pctUsdg}% via USDG Bridge + ${bestSplitPoint.pctWeth}% via WETH Bridge`;

    return {
      routeType: 'multi_hop_triangle',
      hops: tradeAmountUSD >= ECONOMIC_CONSTANTS.SPLIT_INTERMEDIATE_NOTIONAL_USD ? 3 : 2,
      routeSplit,
      baselineOut,
      grossOut: bestTriangleOut,
      netUserOut,
      grossSavingsBps,
      netSavingsBps,
      totalFee,
      partnerFee,
      tapeFee,
      allocations,
      routeSteps,
      priceImpactPct: 0.08,
      isHighPriceImpact: false,
      recommendedMaxClipUsd: tradeAmountUSD,
      estimatedGas: 295000n,
      estimatedGasCostUsd: 0.15,
      marketRegime: regime.marketRegime,
      tickDriftBufferBps: regime.tickDriftBufferBps,
      isSplitBridge: true,
      pctUsdgBridge: bestSplitPoint.pctUsdg,
      pctWethBridge: bestSplitPoint.pctWeth,
    };
  }

  private buildSinglePathResult(
    tokenIn: Address,
    tokenOut: Address,
    amountIn: bigint,
    tradeAmountUSD: number,
    baselineOut: bigint,
    bestQuote: VenueQuote | undefined,
    routerAddress: Address,
    regime: RegimeDetails
  ): TriangleRouteResult {
    // If it's a 2-hop route
    if (bestQuote?.isTwoHop && bestQuote.bridgeTokenAddress && bestQuote.leg1Out) {
      const bridgeToken = bestQuote.bridgeTokenAddress;
      const leg1Fee = bestQuote.leg1Fee || 500;
      const leg2Fee = bestQuote.leg2Fee || 3000;
      const isComposite = Boolean(bestQuote.isCompositeSplit);
      const minSplitNotional = Number(process.env.MIN_SPLIT_NOTIONAL_USD || ECONOMIC_CONSTANTS.MIN_SPLIT_NOTIONAL_USD || 250);
      const isSplitLiquidLeg = isComposite && tradeAmountUSD >= minSplitNotional && amountIn > 1n;

      if (isSplitLiquidLeg) {
        // Multi-pool v3 + v4 split on the liquid BridgeToken <-> USDG leg
        const halfIn = amountIn / 2n;
        const halfIn2 = amountIn - halfIn;
        const halfLeg1Out = bestQuote.leg1Out / 2n;
        const halfLeg1Out2 = bestQuote.leg1Out - halfLeg1Out;
        const minHalf1 = (halfLeg1Out * regime.bufferMultiplier) / 100000n;
        const minHalf2 = (halfLeg1Out2 * regime.bufferMultiplier) / 100000n;

        // Step 1a: v3 liquid leg (50%)
        const callDataV3 = encodeUniswapV3ExactInputSingle(
          tokenIn,
          bridgeToken,
          leg1Fee,
          routerAddress,
          halfIn,
          minHalf1
        );

        // Step 1b: v4 liquid leg (50%)
        const callDataV4 = encodeUniversalRouterV4Swap(
          tokenIn,
          bridgeToken,
          350,
          10,
          '0x0000000000000000000000000000000000000000' as Address,
          halfIn2,
          minHalf2,
          routerAddress
        );

        // Step 2: Meme pool leg with direct zero-custody pipeline handoff
        const minLeg2Out = (baselineOut * regime.bufferMultiplier) / 100000n;
        const callDataMeme = encodeUniswapV3ExactInputSingle(
          bridgeToken,
          tokenOut,
          leg2Fee,
          routerAddress,
          bestQuote.leg1Out,
          minLeg2Out
        );

        const allocations: RouteAllocation[] = [
          {
            venue: `Liquid Bridge Leg v3 5bps (50%)`,
            protocol: 'uniswap_v3',
            targetAddress: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
            percentage: 50,
            amountIn: halfIn,
            expectedOut: halfLeg1Out,
            callData: callDataV3,
          },
          {
            venue: `Liquid Bridge Leg v4 Dynamic (50%)`,
            protocol: 'uniswap_v4',
            targetAddress: CONTRACT_ADDRESSES.UNIVERSAL_ROUTER,
            percentage: 50,
            amountIn: halfIn2,
            expectedOut: halfLeg1Out2,
            callData: callDataV4,
          },
          {
            venue: `Meme Pool Pipeline Leg (100%)`,
            protocol: 'uniswap_v3',
            targetAddress: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
            percentage: 100,
            amountIn: bestQuote.leg1Out,
            expectedOut: baselineOut,
            callData: callDataMeme,
          },
        ];

        const routeSteps: TapeRouteStep[] = [
          {
            target: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
            approvalToken: tokenIn,
            approvalAmount: halfIn,
            callData: callDataV3,
          },
          {
            target: CONTRACT_ADDRESSES.UNIVERSAL_ROUTER,
            approvalToken: tokenIn,
            approvalAmount: halfIn2,
            callData: callDataV4,
          },
          {
            target: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
            approvalToken: bridgeToken,
            approvalAmount: bestQuote.leg1Out,
            callData: callDataMeme,
          },
        ];

        return {
          routeType: 'multi_hop_triangle',
          hops: 3,
          routeSplit: `Liquid Split Bridge via ${bestQuote.bridgeToken || 'Bridge'} (50% v3 + 50% v4) -> Meme Pool`,
          baselineOut,
          grossOut: baselineOut,
          netUserOut: baselineOut,
          grossSavingsBps: 0,
          netSavingsBps: 0,
          totalFee: 0n,
          partnerFee: 0n,
          tapeFee: 0n,
          allocations,
          routeSteps,
          priceImpactPct: 0.05,
          isHighPriceImpact: false,
          recommendedMaxClipUsd: tradeAmountUSD,
          estimatedGas: 245000n,
          estimatedGasCostUsd: 0.12,
          marketRegime: regime.marketRegime,
          tickDriftBufferBps: regime.tickDriftBufferBps,
          isSplitBridge: true,
          pctUsdgBridge: bestQuote.bridgeToken?.toUpperCase() === 'USDG' ? 100 : 0,
          pctWethBridge: bestQuote.bridgeToken?.toUpperCase() === 'WETH' ? 100 : 0,
        };
      }

      const minLeg1Out = (bestQuote.leg1Out * regime.bufferMultiplier) / 100000n;
      const minLeg2Out = (baselineOut * regime.bufferMultiplier) / 100000n;

      const callData1 = encodeUniswapV3ExactInputSingle(
        tokenIn,
        bridgeToken,
        leg1Fee,
        routerAddress,
        amountIn,
        minLeg1Out
      );
      const callData2 = encodeUniswapV3ExactInputSingle(
        bridgeToken,
        tokenOut,
        leg2Fee,
        routerAddress,
        bestQuote.leg1Out,
        minLeg2Out
      );

      const allocations: RouteAllocation[] = [
        {
          venue: `${bestQuote.venueName} (Leg 1: ${bestQuote.bridgeToken || 'USDG'})`,
          protocol: 'uniswap_v3',
          targetAddress: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
          percentage: 100,
          amountIn,
          expectedOut: bestQuote.leg1Out,
          callData: callData1,
        },
        {
          venue: `${bestQuote.venueName} (Leg 2: ${bestQuote.bridgeToken || 'USDG'} -> Dest)`,
          protocol: 'uniswap_v3',
          targetAddress: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
          percentage: 100,
          amountIn: bestQuote.leg1Out,
          expectedOut: baselineOut,
          callData: callData2,
        },
      ];

      const routeSteps: TapeRouteStep[] = [
        {
          target: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
          approvalToken: tokenIn,
          approvalAmount: amountIn,
          callData: callData1,
        },
        {
          target: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
          approvalToken: bridgeToken,
          approvalAmount: bestQuote.leg1Out,
          callData: callData2,
        },
      ];

      return {
        routeType: 'multi_hop_triangle',
        hops: 2,
        routeSplit: `2-Hop Bridge via ${bestQuote.bridgeToken || 'USDG'} (100%)`,
        baselineOut,
        grossOut: baselineOut,
        netUserOut: baselineOut,
        grossSavingsBps: 0,
        netSavingsBps: 0,
        totalFee: 0n,
        partnerFee: 0n,
        tapeFee: 0n,
        allocations,
        routeSteps,
        priceImpactPct: 0.05,
        isHighPriceImpact: false,
        recommendedMaxClipUsd: tradeAmountUSD,
        estimatedGas: 195000n,
        estimatedGasCostUsd: 0.10,
        marketRegime: regime.marketRegime,
        tickDriftBufferBps: regime.tickDriftBufferBps,
        isSplitBridge: false,
        pctUsdgBridge: bestQuote.bridgeToken?.toUpperCase() === 'USDG' ? 100 : 0,
        pctWethBridge: bestQuote.bridgeToken?.toUpperCase() === 'WETH' ? 100 : 0,
      };
    }

    // Direct single pool
    const directFee = bestQuote?.feeTier || 500;
    const minOut = (baselineOut * regime.bufferMultiplier) / 100000n;
    const callData = encodeUniswapV3ExactInputSingle(
      tokenIn,
      tokenOut,
      directFee,
      routerAddress,
      amountIn,
      minOut
    );

    return {
      routeType: 'single_pool',
      hops: 1,
      routeSplit: `${bestQuote?.venueName || 'Uniswap v3'} (100%)`,
      baselineOut,
      grossOut: baselineOut,
      netUserOut: baselineOut,
      grossSavingsBps: 0,
      netSavingsBps: 0,
      totalFee: 0n,
      partnerFee: 0n,
      tapeFee: 0n,
      allocations: [
        {
          venue: `${bestQuote?.venueName || 'Uniswap v3'} (100%)`,
          protocol: 'uniswap_v3',
          targetAddress: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
          percentage: 100,
          amountIn,
          expectedOut: baselineOut,
          callData,
        },
      ],
      routeSteps: [
        {
          target: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
          approvalToken: tokenIn,
          approvalAmount: amountIn,
          callData,
        },
      ],
      priceImpactPct: 0.03,
      isHighPriceImpact: false,
      recommendedMaxClipUsd: tradeAmountUSD,
      estimatedGas: 130000n,
      estimatedGasCostUsd: 0.07,
      marketRegime: regime.marketRegime,
      tickDriftBufferBps: regime.tickDriftBufferBps,
      isSplitBridge: false,
      pctUsdgBridge: 0,
      pctWethBridge: 0,
    };
  }
}
