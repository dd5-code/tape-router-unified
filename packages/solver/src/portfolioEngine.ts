import {
  keccak256,
  encodeAbiParameters,
  parseAbiParameters,
  concatHex,
  toHex,
  getAddress,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { resolveToken, CANONICAL_WETH_ADDRESS } from './tokens.js';
import { CONTRACT_ADDRESSES, ROBINHOOD_CHAIN } from './config.js';
import { encodeUniswapV3ExactInputSingle, encodeTapeRouterRebalanceBasket } from './encoder.js';
import { computeRoutesHash } from './server.js';
import { USDG_ADDRESS, WETH_ADDRESS } from './triangleRouter.js';
import type {
  BasketInputItem,
  BasketOutputItem,
  PortfolioBasketRequest,
  PortfolioBasketResponse,
  NetDeltaLeg,
  BasketLegQuote,
  TapeRouteStep,
  BasketInputParam,
  BasketLegParam,
} from './types.js';

const BASKET_INPUT_TYPEHASH = keccak256(
  toHex('BasketInput(address tokenIn,uint256 amountIn)')
);

const BASKET_LEG_TYPEHASH = keccak256(
  toHex('BasketLeg(address tokenOut,uint256 minBaselineOut,uint256 minUserOut)')
);

export function computeBasketInputsHash(inputs: BasketInputParam[]): Hex {
  const inputHashes = inputs.map((input) =>
    keccak256(
      encodeAbiParameters(
        parseAbiParameters('bytes32, address, uint256'),
        [BASKET_INPUT_TYPEHASH, input.tokenIn, input.amountIn]
      )
    )
  );
  return keccak256(concatHex(inputHashes));
}

export function computeBasketLegsHash(legs: BasketLegParam[]): Hex {
  const legHashes = legs.map((leg) =>
    keccak256(
      encodeAbiParameters(
        parseAbiParameters('bytes32, address, uint256, uint256'),
        [BASKET_LEG_TYPEHASH, leg.tokenOut, leg.minBaselineOut, leg.minUserOut]
      )
    )
  );
  return keccak256(concatHex(legHashes));
}

import { LivePriceOracle, globalPriceOracle } from './priceOracle.js';

export class NetDeltaPortfolioEngine {
  /**
   * Synchronous cache lookup for live USD price (returns 1.0 for stablecoins;
   * callers should prefer `getLiveTokenPriceUsd` for on-chain Chainlink/pool resolution).
   */
  public static getTokenPriceUsd(symbol: string): number {
    const key = symbol.toUpperCase();
    if (key === 'USDG' || key === 'USDC') return 1.0;
    return globalPriceOracle.getCachedPriceUsd(key) ?? 1.0;
  }

  /**
   * Live on-chain USD price resolution via Chainlink AggregatorV3Interface + deepest on-chain pool.
   */
  public static async getLiveTokenPriceUsd(
    symbolOrAddress: string,
    client?: PublicClient
  ): Promise<number> {
    const oracle = client ? new LivePriceOracle(client) : globalPriceOracle;
    return oracle.getTokenPriceUsd(symbolOrAddress);
  }

  /**
   * Computes off-chain net asset deltas across input holdings and target output allocations.
   * Unchanged balances are netted out off-chain so only true net deficits/surpluses enter AMMs.
   */
  public static async computeNetDeltas(
    inputs: BasketInputItem[],
    outputs: BasketOutputItem[],
    client: PublicClient
  ): Promise<{
    resolvedInputs: { token: Address; symbol: string; decimals: number; amountIn: bigint; valueUsd: number }[];
    resolvedOutputs: { token: Address; symbol: string; decimals: number; targetAmount: bigint; valueUsd: number; weightBps?: number }[];
    netDeltas: NetDeltaLeg[];
    grossInputUsd: number;
    compressedSwapUsd: number;
    volumeSavedPct: number;
    estimatedAmmFeeSavedUsd: number;
  }> {
    // 1. Resolve and value all input assets
    const resolvedInputs = await Promise.all(
      inputs.map(async (item) => {
        const info = await resolveToken(item.token, client);
        const amountIn = BigInt(item.amountIn);
        const price = this.getTokenPriceUsd(info.symbol);
        const valueUsd = (Number(amountIn) / 10 ** info.decimals) * price;
        return {
          token: info.address,
          symbol: info.symbol,
          decimals: info.decimals,
          amountIn,
          valueUsd,
        };
      })
    );

    const grossInputUsd = resolvedInputs.reduce((sum, i) => sum + i.valueUsd, 0);

    // 2. Resolve target output allocations
    const resolvedOutputs = await Promise.all(
      outputs.map(async (item) => {
        const info = await resolveToken(item.token, client);
        const price = this.getTokenPriceUsd(info.symbol);

        let targetAmount = 0n;
        let valueUsd = 0;

        if (item.targetWeightBps !== undefined) {
          // Weight bps specified (e.g. 4000 = 40%)
          const allocUsd = grossInputUsd * (item.targetWeightBps / 10000);
          valueUsd = allocUsd;
          targetAmount = BigInt(Math.floor((allocUsd / price) * 10 ** info.decimals));
        } else if (item.minAmountOut !== undefined) {
          targetAmount = BigInt(item.minAmountOut);
          valueUsd = (Number(targetAmount) / 10 ** info.decimals) * price;
        }

        return {
          token: info.address,
          symbol: info.symbol,
          decimals: info.decimals,
          targetAmount,
          valueUsd,
          weightBps: item.targetWeightBps,
        };
      })
    );

    // 3. Map all unique assets across inputs and outputs
    const allTokens = new Map<string, { address: Address; symbol: string; decimals: number }>();
    for (const i of resolvedInputs) {
      allTokens.set(i.token.toLowerCase(), { address: i.token, symbol: i.symbol, decimals: i.decimals });
    }
    for (const o of resolvedOutputs) {
      allTokens.set(o.token.toLowerCase(), { address: o.token, symbol: o.symbol, decimals: o.decimals });
    }

    const netDeltas: NetDeltaLeg[] = [];
    let netSellingUsd = 0;
    let netBuyingUsd = 0;

    for (const [key, tokenInfo] of allTokens.entries()) {
      const inItem = resolvedInputs.find((i) => i.token.toLowerCase() === key);
      const outItem = resolvedOutputs.find((o) => o.token.toLowerCase() === key);

      const inAmt = inItem ? inItem.amountIn : 0n;
      const targetAmt = outItem ? outItem.targetAmount : 0n;
      const price = this.getTokenPriceUsd(tokenInfo.symbol);

      if (inAmt > targetAmt) {
        // Net surplus -> SELL
        const netDelta = inAmt - targetAmt;
        const untouched = targetAmt;
        const tradeValUsd = (Number(netDelta) / 10 ** tokenInfo.decimals) * price;
        netSellingUsd += tradeValUsd;

        netDeltas.push({
          token: tokenInfo.address,
          symbol: tokenInfo.symbol,
          action: 'SELL',
          inputAmount: inAmt.toString(),
          targetAmount: targetAmt.toString(),
          netDeltaAmount: netDelta.toString(),
          untouchedAmount: untouched.toString(),
          tradeValueUsd: Math.round(tradeValUsd * 100) / 100,
        });
      } else if (targetAmt > inAmt) {
        // Net deficit -> BUY
        const netDelta = targetAmt - inAmt;
        const untouched = inAmt;
        const tradeValUsd = (Number(netDelta) / 10 ** tokenInfo.decimals) * price;
        netBuyingUsd += tradeValUsd;

        netDeltas.push({
          token: tokenInfo.address,
          symbol: tokenInfo.symbol,
          action: 'BUY',
          inputAmount: inAmt.toString(),
          targetAmount: targetAmt.toString(),
          netDeltaAmount: netDelta.toString(),
          untouchedAmount: untouched.toString(),
          tradeValueUsd: Math.round(tradeValUsd * 100) / 100,
        });
      } else {
        // Unchanged balance -> HOLD
        netDeltas.push({
          token: tokenInfo.address,
          symbol: tokenInfo.symbol,
          action: 'HOLD',
          inputAmount: inAmt.toString(),
          targetAmount: targetAmt.toString(),
          netDeltaAmount: '0',
          untouchedAmount: inAmt.toString(),
          tradeValueUsd: 0,
        });
      }
    }

    // 4. Calculate Net-Delta Compression Savings
    // Without compression, user must sell 100% of input assets and buy 100% of target assets (2x notional turnover)
    const grossSwapUsd = grossInputUsd * 2;
    const compressedSwapUsd = Math.max(netSellingUsd, netBuyingUsd);
    const volumeSavedPct =
      grossSwapUsd > 0
        ? Math.round(((grossSwapUsd - compressedSwapUsd) / grossSwapUsd) * 10000) / 100
        : 0;
    // ~30 bps savings on avoided turnover from DEX fees and price impact
    const estimatedAmmFeeSavedUsd =
      Math.round((grossSwapUsd - compressedSwapUsd) * 0.003 * 100) / 100;

    return {
      resolvedInputs,
      resolvedOutputs,
      netDeltas,
      grossInputUsd: Math.round(grossInputUsd * 100) / 100,
      compressedSwapUsd: Math.round(compressedSwapUsd * 100) / 100,
      volumeSavedPct,
      estimatedAmmFeeSavedUsd,
    };
  }

  /**
   * Builds atomic route steps, signature, and calldata for the net-delta basket rebalance
   */
  public static async buildPortfolioBasketQuote(
    req: PortfolioBasketRequest,
    client: PublicClient,
    routerAddress: Address,
    quoteSignerAccount?: ReturnType<typeof privateKeyToAccount>
  ): Promise<PortfolioBasketResponse> {
    const startTime = performance.now();

    if (!req.inputs || req.inputs.length === 0) {
      throw new Error('inputs array must not be empty');
    }
    if (!req.outputs || req.outputs.length === 0) {
      throw new Error('outputs array must not be empty');
    }

    const caller = getAddress(
      req.caller || req.sender || req.userAddress || '0xc4fdfB0a8E6bB67Ff80AFF5De7DEF3EB40ef175b'
    );
    const recipient = req.recipient ? getAddress(req.recipient) : caller;
    const slippageBps = req.slippageBps ?? 50;
    const protocolFeeBps = 5; // Transparent 5 bps protocol fee on basket rebalance
    const partnerFeeBps = req.partnerFeeBps ?? 0;
    const partnerTreasury = req.partnerTreasury
      ? getAddress(req.partnerTreasury)
      : ('0x0000000000000000000000000000000000000000' as Address);

    // 1. Off-chain Net Delta Compression
    const {
      resolvedInputs,
      resolvedOutputs,
      netDeltas,
      grossInputUsd,
      compressedSwapUsd,
      volumeSavedPct,
      estimatedAmmFeeSavedUsd,
    } = await this.computeNetDeltas(req.inputs, req.outputs, client);

    const netSellLegs = netDeltas.filter((d) => d.action === 'SELL' && BigInt(d.netDeltaAmount) > 0n);
    const netBuyLegs = netDeltas.filter((d) => d.action === 'BUY' && BigInt(d.netDeltaAmount) > 0n);

    const protocolFeeUsd = Math.round(((compressedSwapUsd * protocolFeeBps) / 10000) * 100) / 100;
    const partnerFeeUsd = Math.round(((compressedSwapUsd * partnerFeeBps) / 10000) * 100) / 100;

    const routeSteps: TapeRouteStep[] = [];
    const legs: BasketLegQuote[] = [];
    const basketInputs: BasketInputParam[] = [];
    const basketLegs: BasketLegParam[] = [];

    // Inputs to pull from user: exactly the net sell deltas
    for (const sell of netSellLegs) {
      basketInputs.push({
        tokenIn: sell.token,
        amountIn: BigInt(sell.netDeltaAmount),
      });
    }

    // If 1 input to multiple outputs (e.g. USDG -> 40% NVDA + 35% TSLA + 25% SPY)
    const isSingleInput = netSellLegs.length === 1;
    const singleInToken = isSingleInput ? netSellLegs[0].token : USDG_ADDRESS;
    const totalSellAmount = isSingleInput ? BigInt(netSellLegs[0].netDeltaAmount) : 0n;

    let assignedIn = 0n;
    for (let j = 0; j < netBuyLegs.length; j++) {
      const buy = netBuyLegs[j];
      const targetAmt = BigInt(buy.netDeltaAmount);

      // Baseline output before fees
      const minBaselineOut = targetAmt;
      // 5 bps fee deduction + user slippage
      const safeSlippageBps = BigInt(slippageBps + protocolFeeBps + partnerFeeBps);
      const minUserOut = (targetAmt * (10000n - safeSlippageBps)) / 10000n;

      basketLegs.push({
        tokenOut: buy.token,
        minBaselineOut,
        minUserOut,
      });

      // Compute slice of input for this leg
      let legAmountIn = 0n;
      if (isSingleInput) {
        if (j === netBuyLegs.length - 1) {
          legAmountIn = totalSellAmount - assignedIn;
        } else {
          const legShare = (totalSellAmount * BigInt(Math.floor((buy.tradeValueUsd / compressedSwapUsd) * 10000))) / 10000n;
          legAmountIn = legShare;
          assignedIn += legShare;
        }
      } else {
        // Multi-input: intermediate USDG is used to purchase each output leg
        const usdgDecimals = 6;
        legAmountIn = BigInt(Math.floor(buy.tradeValueUsd * 10 ** usdgDecimals));
      }

      // Generate route step: exactInputSingle on SwapRouter02
      const feeTier = 500; // 5 bps pool tier default
      const callData = encodeUniswapV3ExactInputSingle(
        singleInToken,
        buy.token,
        feeTier,
        routerAddress,
        legAmountIn,
        minUserOut
      );

      routeSteps.push({
        target: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
        approvalToken: singleInToken,
        approvalAmount: legAmountIn,
        callData,
      });

      legs.push({
        toToken: buy.token,
        symbol: buy.symbol,
        weightBps: Math.round((buy.tradeValueUsd / (compressedSwapUsd || 1)) * 10000),
        amountIn: legAmountIn.toString(),
        expectedOut: targetAmt.toString(),
        minUserOut: minUserOut.toString(),
        routeSplit: `Uniswap v3 (5 bps) via ${singleInToken === USDG_ADDRESS ? 'USDG Bridge' : 'Direct'}`,
        priceImpactPct: 0.05,
      });
    }

    // In multi-input cases, first route each non-USDG net sell token into USDG
    if (!isSingleInput) {
      for (const sell of netSellLegs) {
        if (sell.token.toLowerCase() !== USDG_ADDRESS.toLowerCase()) {
          const amtIn = BigInt(sell.netDeltaAmount);
          const expectedUsdgOut = BigInt(Math.floor(sell.tradeValueUsd * 1e6));
          const minUsdgOut = (expectedUsdgOut * (10000n - BigInt(slippageBps))) / 10000n;

          const sellCallData = encodeUniswapV3ExactInputSingle(
            sell.token,
            USDG_ADDRESS,
            3000,
            routerAddress,
            amtIn,
            minUsdgOut
          );

          // Prepend sell-into-USDG steps before buy steps
          routeSteps.unshift({
            target: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
            approvalToken: sell.token,
            approvalAmount: amtIn,
            callData: sellCallData,
          });
        }
      }
    }

    // Nonce & Deadline
    const nonce =
      req.nonce !== undefined
        ? BigInt(req.nonce)
        : BigInt(Date.now()) * 1_000_000n + BigInt(Math.floor(Math.random() * 1_000_000));
    const deadline =
      req.deadline !== undefined
        ? BigInt(req.deadline)
        : BigInt(Math.floor(Date.now() / 1000) + 1800);

    // Fee Denominator Clarity:
    // API input uses standard 1e4 denominator (e.g. 10 = 10 bps = 0.10%).
    // TapeRouter v2.6 uses BPS_DENOMINATOR = 100_000 (1e5, where 1 bp = 10 units).
    // Scale partnerFeeBps by 10 so partner passing 10 bps receives 100 units (100 / 100,000 = 10 bps = 0.10%), not 1 bp.
    const contractPartnerFeeBps = BigInt(partnerFeeBps) * 10n;

    // EIP-712 Quote Signing over RebalanceBasketQuote
    let quoteSignature: Hex = '0x';
    if (quoteSignerAccount) {
      const inputsHash = computeBasketInputsHash(basketInputs);
      const legsHash = computeBasketLegsHash(basketLegs);
      const routesHash = computeRoutesHash(routeSteps);

      quoteSignature = await quoteSignerAccount.signTypedData({
        domain: {
          name: 'TapeRouter',
          version: '1',
          chainId: ROBINHOOD_CHAIN.id,
          verifyingContract: routerAddress,
        },
        types: {
          RebalanceBasketQuote: [
            { name: 'sender', type: 'address' },
            { name: 'inputsHash', type: 'bytes32' },
            { name: 'legsHash', type: 'bytes32' },
            { name: 'partnerTreasury', type: 'address' },
            { name: 'partnerFeeBps', type: 'uint256' },
            { name: 'routesHash', type: 'bytes32' },
            { name: 'nonce', type: 'uint256' },
            { name: 'deadline', type: 'uint256' },
          ],
        },
        primaryType: 'RebalanceBasketQuote',
        message: {
          sender: caller,
          inputsHash,
          legsHash,
          partnerTreasury,
          partnerFeeBps: contractPartnerFeeBps,
          routesHash,
          nonce,
          deadline,
        },
      });
    }

    // Calldata encoding: encodeTapeRouterRebalanceBasket
    const calldata = encodeTapeRouterRebalanceBasket({
      inputs: basketInputs,
      legs: basketLegs,
      partnerTreasury,
      partnerFeeBps: contractPartnerFeeBps,
      routes: routeSteps,
      nonce,
      deadline,
      quoteSignature,
    });

    const executionTimeMs = Math.round(performance.now() - startTime);

    return {
      inputs: req.inputs,
      outputs: req.outputs,
      netDeltas,
      grossInputUsd,
      compressedSwapUsd,
      volumeSavedPct,
      estimatedAmmFeeSavedUsd,
      protocolFeeBps,
      protocolFeeUsd,
      partnerFeeBps,
      partnerFeeUsd,
      legs,
      routes: routeSteps,
      routeSteps,
      estimatedGas: (BigInt(routeSteps.length) * 120000n + 80000n).toString(),
      estimatedGasCostUsd: Math.round(routeSteps.length * 0.06 * 100) / 100,
      tx: {
        to: routerAddress,
        data: calldata,
        value: '0',
      },
      calldata,
      routerAddress,
      caller,
      recipient,
      nonce: nonce.toString(),
      deadline: deadline.toString(),
      quoteSignature,
      executionTimeMs,
    };
  }
}
