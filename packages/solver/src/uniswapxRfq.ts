/**
 * UniswapX RFQ Quoter (ParamAPI) Webhook Handler — Robinhood Chain (4663)
 *
 * Implements UniswapX's RFQ Quoter HTTP schema at `POST /v1/uniswapx/rfq`:
 *   - Handles circuit-breaker payloads (`{ blockUntilTimestamp }`) -> HTTP 200 + critical alert
 *   - Validates chainId === 4663 (and tokenInChainId / tokenOutChainId === 4663) -> HTTP 204 otherwise
 *   - Quotes EXACT_INPUT and EXACT_OUTPUT via our warm hybrid v3 + hooked v4 solver
 *   - Applies fade-protection buffer (`UNISWAPX_RFQ_BUFFER_BPS`, default 5 bps) + live L2 gas
 *   - Enforces strict <450ms timeout so requests never hang (returns HTTP 204 on timeout/unquotable)
 */

import crypto from 'node:crypto';
import { getAddress, type Address } from 'viem';
import { ROBINHOOD_CHAIN } from './config.js';
import { globalPriceOracle } from './priceOracle.js';
import { resolveToken } from './tokens.js';
import type { SolverServer } from './server.js';

export const DEFAULT_UNISWAPX_FILLER =
  '0x1294f4DBE7b6D7B89515F59BbBB0C3a3Ff903Bc4' as Address;

export interface UniswapXRfqRequest {
  requestId?: string;
  quoteId?: string;
  chainId?: number | string;
  tokenInChainId?: number | string;
  tokenOutChainId?: number | string;
  tokenIn?: string;
  tokenOut?: string;
  amount?: string;
  amountIn?: string;
  amountOut?: string;
  type?: 'EXACT_INPUT' | 'EXACT_OUTPUT' | string;
  swapper?: string;
  blockUntilTimestamp?: number | string;
}

export interface UniswapXRfqResponse {
  requestId: string;
  quoteId: string;
  chainId: 4663;
  tokenIn: Address;
  amountIn: string;
  tokenOut: Address;
  amountOut: string;
  filler: Address;
}

export type RfqHandlerResult =
  | { statusCode: 200; body: UniswapXRfqResponse | { status: 'acknowledged'; blockUntilTimestamp: number } }
  | { statusCode: 204 };

const DEFAULT_RFQ_TIMEOUT_MS = 450;
const RFQ_GAS_UNITS = 703_000;

export async function handleUniswapXRfqRequest(
  solver: SolverServer,
  payload: UniswapXRfqRequest
): Promise<RfqHandlerResult> {
  // 1. UniswapX Circuit-Breaker notification (`{ "blockUntilTimestamp": number }`)
  if (payload && payload.blockUntilTimestamp !== undefined && payload.blockUntilTimestamp !== null) {
    const ts = Number(payload.blockUntilTimestamp);
    const iso = Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000).toISOString() : String(payload.blockUntilTimestamp);
    const remainingSec = Number.isFinite(ts) ? Math.max(0, ts - Math.floor(Date.now() / 1000)) : 0;
    console.error(
      `[UNISWAPX_CIRCUIT_BREAKER] CRITICAL: UniswapX RFQ quoter blocked until ${iso} (unix=${ts}, remaining=${remainingSec}s)`
    );
    return {
      statusCode: 200,
      body: { status: 'acknowledged', blockUntilTimestamp: Number.isFinite(ts) ? ts : 0 },
    };
  }

  // 2. Strict Chain ID validation (Robinhood Chain 4663 only)
  const chainId = payload.chainId !== undefined ? Number(payload.chainId) : undefined;
  const inChainId = payload.tokenInChainId !== undefined ? Number(payload.tokenInChainId) : undefined;
  const outChainId = payload.tokenOutChainId !== undefined ? Number(payload.tokenOutChainId) : undefined;

  const effectiveChain = chainId ?? inChainId ?? outChainId;
  if (effectiveChain !== ROBINHOOD_CHAIN.id) {
    return { statusCode: 204 };
  }
  if (inChainId !== undefined && inChainId !== ROBINHOOD_CHAIN.id) {
    return { statusCode: 204 };
  }
  if (outChainId !== undefined && outChainId !== ROBINHOOD_CHAIN.id) {
    return { statusCode: 204 };
  }

  // 3. Validate token addresses and amount
  if (!payload.tokenIn || !payload.tokenOut) {
    return { statusCode: 204 };
  }

  const swapType = (payload.type || 'EXACT_INPUT').toUpperCase();
  if (swapType !== 'EXACT_INPUT' && swapType !== 'EXACT_OUTPUT') {
    return { statusCode: 204 };
  }

  const rawAmtStr =
    payload.amount ??
    (swapType === 'EXACT_INPUT' ? payload.amountIn : payload.amountOut);
  if (!rawAmtStr) return { statusCode: 204 };

  let rawAmount: bigint;
  try {
    rawAmount = BigInt(String(rawAmtStr).trim());
  } catch {
    return { statusCode: 204 };
  }
  if (rawAmount <= 0n) return { statusCode: 204 };

  const filler = getAddress(
    (process.env.TAPE_UNISWAPX_FILLER_ADDRESS as Address) || DEFAULT_UNISWAPX_FILLER
  );
  const bufferBps = BigInt(Math.max(0, Number(process.env.UNISWAPX_RFQ_BUFFER_BPS ?? 5)));
  const timeoutMs = Math.max(50, Number(process.env.UNISWAPX_RFQ_TIMEOUT_MS || DEFAULT_RFQ_TIMEOUT_MS));
  const requestId = payload.requestId || crypto.randomUUID();
  const quoteId = payload.quoteId || crypto.randomUUID();

  // 4. Race quote computation against strict RFQ SLA timeout (default 450ms)
  const work = computeRfqQuote({
    solver,
    requestId,
    quoteId,
    rawTokenIn: payload.tokenIn,
    rawTokenOut: payload.tokenOut,
    rawAmount,
    swapType: swapType as 'EXACT_INPUT' | 'EXACT_OUTPUT',
    filler,
    bufferBps,
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<RfqHandlerResult>((resolve) => {
    timer = setTimeout(() => resolve({ statusCode: 204 }), timeoutMs);
  });

  try {
    return await Promise.race([work, timeoutPromise]);
  } catch {
    return { statusCode: 204 };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function computeRfqQuote(params: {
  solver: SolverServer;
  requestId: string;
  quoteId: string;
  rawTokenIn: string;
  rawTokenOut: string;
  rawAmount: bigint;
  swapType: 'EXACT_INPUT' | 'EXACT_OUTPUT';
  filler: Address;
  bufferBps: bigint;
}): Promise<RfqHandlerResult> {
  const { solver, requestId, quoteId, rawTokenIn, rawTokenOut, rawAmount, swapType, filler, bufferBps } = params;

  const [inInfo, outInfo] = await Promise.all([
    resolveToken(rawTokenIn).catch(() => undefined),
    resolveToken(rawTokenOut).catch(() => undefined),
  ]);
  if (!inInfo || !outInfo) return { statusCode: 204 };
  if (inInfo.address.toLowerCase() === outInfo.address.toLowerCase()) return { statusCode: 204 };

  // Use cached live ETH price + gas estimate on warm path (<1ms) to stay well under 50ms SLA
  const cachedEthUsd = globalPriceOracle.getCachedPriceUsd('WETH');
  let l2GasUsd = 0.025;
  if (cachedEthUsd !== undefined) {
    l2GasUsd = ((RFQ_GAS_UNITS * 20_000_000) / 1e18) * cachedEthUsd;
  } else {
    try {
      const g = await globalPriceOracle.computeGasCostUsd(RFQ_GAS_UNITS);
      l2GasUsd = g.gasCostUsd;
    } catch {
      l2GasUsd = 0.025;
    }
  }

  if (swapType === 'EXACT_INPUT') {
    const quote = await solver.handleQuoteRequest({
      tokenIn: inInfo.address,
      tokenOut: outInfo.address,
      amountIn: rawAmount.toString(),
      caller: filler,
      recipient: filler,
      userAddress: filler,
      slippageBps: 50,
      useUnified: true,
    });

    if (!quote.routeSteps?.length || quote.routeSummary === 'None') {
      return { statusCode: 204 };
    }

    const grossOut = BigInt(quote.netUserOut);
    if (grossOut <= 0n) return { statusCode: 204 };

    // Apply fade-protection buffer (default 5 bps)
    const afterFade = (grossOut * (10_000n - bufferBps)) / 10_000n;

    // Deduct L2 gas cost in tokenOut base units
    const outPriceUsd =
      globalPriceOracle.getCachedPriceUsd(outInfo.symbol) ??
      globalPriceOracle.getCachedPriceUsd(outInfo.address) ??
      (outInfo.symbol === 'USDG' || outInfo.symbol === 'USDC' ? 1.0 : undefined);

    let gasOutUnits = 0n;
    if (outPriceUsd && outPriceUsd > 0) {
      gasOutUnits = BigInt(Math.ceil((l2GasUsd / outPriceUsd) * 10 ** outInfo.decimals));
    } else if (inInfo.symbol === 'USDG' || inInfo.symbol === 'USDC') {
      // Derive implied output token price from trade itself
      const inUsd = Number(rawAmount) / 10 ** inInfo.decimals;
      const outTokens = Number(grossOut) / 10 ** outInfo.decimals;
      if (inUsd > 0 && outTokens > 0) {
        const impliedOutUsd = inUsd / outTokens;
        gasOutUnits = BigInt(Math.ceil((l2GasUsd / impliedOutUsd) * 10 ** outInfo.decimals));
      }
    }

    if (afterFade <= gasOutUnits) return { statusCode: 204 };
    const finalOut = afterFade - gasOutUnits;

    return {
      statusCode: 200,
      body: {
        requestId,
        quoteId,
        chainId: 4663,
        tokenIn: inInfo.address,
        amountIn: rawAmount.toString(),
        tokenOut: outInfo.address,
        amountOut: finalOut.toString(),
        filler,
      },
    };
  }

  // EXACT_OUTPUT: reverse-quote tokenOut -> tokenIn for desired rawAmount, then add fade buffer + L2 gas
  const revQuote = await solver.handleQuoteRequest({
    tokenIn: outInfo.address,
    tokenOut: inInfo.address,
    amountIn: rawAmount.toString(),
    caller: filler,
    recipient: filler,
    userAddress: filler,
    slippageBps: 50,
    useUnified: true,
  });

  if (!revQuote.routeSteps?.length || revQuote.routeSummary === 'None') {
    return { statusCode: 204 };
  }

  const baseRequiredIn = BigInt(revQuote.netUserOut);
  if (baseRequiredIn <= 0n) return { statusCode: 204 };

  // Add fade-protection buffer (+5 bps + 10 bps round-trip pool-fee compensation)
  const paddedIn = (baseRequiredIn * (10_000n + bufferBps + 10n)) / 10_000n;

  const inPriceUsd =
    globalPriceOracle.getCachedPriceUsd(inInfo.symbol) ??
    globalPriceOracle.getCachedPriceUsd(inInfo.address) ??
    (inInfo.symbol === 'USDG' || inInfo.symbol === 'USDC' ? 1.0 : undefined);

  let gasInUnits = 0n;
  if (inPriceUsd && inPriceUsd > 0) {
    gasInUnits = BigInt(Math.ceil((l2GasUsd / inPriceUsd) * 10 ** inInfo.decimals));
  }

  const finalIn = paddedIn + gasInUnits;
  if (finalIn <= 0n) return { statusCode: 204 };

  return {
    statusCode: 200,
    body: {
      requestId,
      quoteId,
      chainId: 4663,
      tokenIn: inInfo.address,
      amountIn: finalIn.toString(),
      tokenOut: outInfo.address,
      amountOut: rawAmount.toString(),
      filler,
    },
  };
}
