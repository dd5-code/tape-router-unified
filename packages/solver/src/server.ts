import http from 'node:http';
import fs from 'node:fs';
import {
  keccak256,
  encodeAbiParameters,
  parseAbi,
  parseAbiParameters,
  concatHex,
  toHex,
  getAddress,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { MulticallBatchQuoter } from './quoter.js';
import { ConvexSplitOptimizer } from './optimizer.js';
import {
  encodeTapeRouterSwap,
  encodeTapeRouterUnifiedPlan,
  encodeTapeRouterUnifiedExecute,
} from './encoder.js';
import { CONTRACT_ADDRESSES, ROBINHOOD_CHAIN, TAPE_ROUTER_ABI } from './config.js';
import { getMarketRegime, type RegimeDetails } from './regime.js';
import { TickDislocationEngine } from './dislocation.js';
import { NetDeltaPortfolioEngine } from './portfolioEngine.js';
import {
  resolveToken,
  isNativeEth,
  getUniswapTokenList,
  ROBINHOOD_WETH_ADDRESS,
  CANONICAL_WETH_ADDRESS,
} from './tokens.js';
import { globalPoolDiscovery } from './poolDiscovery.js';
import { globalPolicyTuner } from './policyTuner.js';
import { globalPriceOracle } from './priceOracle.js';
import { UniswapXDutchV3Watcher } from './uniswapxFiller.js';
import { renderDashboardHtml } from './dashboardHtml.js';
import { handleUniswapXRfqRequest, type UniswapXRfqRequest } from './uniswapxRfq.js';
import type {
  QuoteRequest,
  QuoteResponse,
  HealthResponse,
  BasketQuoteRequest,
  BasketQuoteResponse,
  BasketLegQuote,
  TapeRouteStep,
  PortfolioBasketRequest,
  PortfolioBasketResponse,
} from './types.js';

const ROUTE_STEP_TYPEHASH = keccak256(
  toHex('RouteStep(address target,address approvalToken,uint256 approvalAmount,bytes callData)')
);

export function computeRoutesHash(routes: TapeRouteStep[]): Hex {
  const stepHashes = routes.map((step) =>
    keccak256(
      encodeAbiParameters(
        parseAbiParameters('bytes32, address, address, uint256, bytes32'),
        [
          ROUTE_STEP_TYPEHASH,
          step.target,
          step.approvalToken,
          step.approvalAmount,
          keccak256(step.callData),
        ]
      )
    )
  );
  return keccak256(concatHex(stepHashes));
}

function safeJsonStringify(data: any): string {
  return JSON.stringify(data, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
}

let openApiSpecCache: string | null = null;
function getOpenApiSpec(): string {
  if (!openApiSpecCache) {
    try {
      const openapiPath = new URL('../openapi.json', import.meta.url);
      openApiSpecCache = fs.readFileSync(openapiPath, 'utf-8');
    } catch {
      openApiSpecCache = JSON.stringify({ openapi: '3.1.0', info: { title: 'Tape Finance API' } });
    }
  }
  return openApiSpecCache;
}

export interface ApiErrorResponse {
  code:
    | 'UNSUPPORTED_PAIR'
    | 'INVALID_AMOUNT'
    | 'INSUFFICIENT_LIQUIDITY'
    | 'SLIPPAGE_OUT_OF_RANGE'
    | 'BAD_REQUEST'
    | 'RATE_LIMITED'
    | 'INTERNAL_ERROR';
  message: string;
  statusCode: number;
}

export function mapSolverError(err: any): ApiErrorResponse {
  if (err?.code && err?.statusCode) {
    return {
      code: err.code,
      message: err.message || 'An error occurred during swap calculation',
      statusCode: err.statusCode,
    };
  }

  const msg = (err?.message || '').toLowerCase();

  if (
    msg.includes('unrecognized token') ||
    msg.includes('invalid address') ||
    msg.includes('unsupported') ||
    msg.includes('cannot be the same')
  ) {
    return {
      code: 'UNSUPPORTED_PAIR',
      message: err?.message || 'One or both tokens are unsupported on Robinhood Chain',
      statusCode: 422,
    };
  }

  if (
    msg.includes('amount') ||
    msg.includes('invalid amount') ||
    msg.includes('greater than 0') ||
    msg.includes('cannot convert')
  ) {
    return {
      code: 'INVALID_AMOUNT',
      message: err?.message || 'Trade amount must be a positive integer in base units',
      statusCode: 400,
    };
  }

  if (msg.includes('slippage') || msg.includes('slippagebps')) {
    return {
      code: 'SLIPPAGE_OUT_OF_RANGE',
      message: err?.message || 'Slippage must be between 0 and 10000 bps (0% - 100%)',
      statusCode: 400,
    };
  }

  if (
    msg.includes('no valid route') ||
    msg.includes('insufficient') ||
    msg.includes('no quotes found') ||
    msg.includes('baseline quote is 0') ||
    msg.includes('failed to generate execution routes')
  ) {
    return {
      code: 'INSUFFICIENT_LIQUIDITY',
      message: err?.message || 'Insufficient on-chain DEX liquidity to route this trade',
      statusCode: 422,
    };
  }

  if (
    msg.includes('missing required') ||
    msg.includes('unexpected') ||
    msg.includes('allocations') ||
    msg.includes('json')
  ) {
    return {
      code: 'INVALID_AMOUNT',
      message: err?.message || 'Malformed or missing parameters',
      statusCode: 400,
    };
  }

  return {
    code: 'INSUFFICIENT_LIQUIDITY',
    message: err?.message || 'Quote computation could not find an executable DEX route',
    statusCode: 422,
  };
}

interface RateLimitBucket {
  tokens: number;
  lastRefill: number;
}

export class ApiRateLimiter {
  private partnerKeys: Set<string>;
  private buckets: Map<string, RateLimitBucket> = new Map();
  private partnerRps = 20;
  private publicRps = 5;

  constructor(partnerKeysStr?: string) {
    const raw = partnerKeysStr ?? process.env.PARTNER_API_KEYS ?? '';
    const keys = raw
      .split(',')
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean);
    this.partnerKeys = new Set(keys);
  }

  public addPartnerKey(key: string) {
    this.partnerKeys.add(key.trim().toLowerCase());
  }

  public checkRateLimit(req: http.IncomingMessage): {
    allowed: boolean;
    limit: number;
    remaining: number;
    reset: number;
    retryAfter?: number;
  } {
    const rawKey = req.headers['x-api-key'] || req.headers['authorization'];
    const apiKey = (Array.isArray(rawKey) ? rawKey[0] : rawKey || '')
      .replace(/^Bearer\s+/i, '')
      .trim()
      .toLowerCase();

    const isPartner = apiKey.length > 0 && this.partnerKeys.has(apiKey);
    const maxCapacity = isPartner ? 30 : 6;
    const refillRate = isPartner ? 20 : 5;

    const forwarded = req.headers['x-forwarded-for'];
    const ip = (typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : req.socket.remoteAddress) || '127.0.0.1';
    const clientKey = isPartner ? `partner:${apiKey}` : `ip:${ip}`;

    const now = Date.now();
    let bucket = this.buckets.get(clientKey);

    if (!bucket) {
      bucket = { tokens: maxCapacity - 1, lastRefill: now };
      this.buckets.set(clientKey, bucket);
      return { allowed: true, limit: refillRate, remaining: maxCapacity - 1, reset: 1 };
    }

    const elapsedSeconds = (now - bucket.lastRefill) / 1000;
    bucket.tokens = Math.min(maxCapacity, bucket.tokens + elapsedSeconds * refillRate);
    bucket.lastRefill = now;

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return {
        allowed: true,
        limit: refillRate,
        remaining: Math.floor(bucket.tokens),
        reset: 1,
      };
    } else {
      const waitTime = Math.ceil((1 - bucket.tokens) / refillRate);
      return {
        allowed: false,
        limit: maxCapacity,
        remaining: 0,
        reset: waitTime,
        retryAfter: waitTime || 1,
      };
    }
  }
}

export class SolverServer {
  private quoter: MulticallBatchQuoter;
  private optimizer: ConvexSplitOptimizer;
  private startTime: number;
  private server?: http.Server;
  private uniswapxWatcher?: UniswapXDutchV3Watcher;
  private routerAddress: Address;
  private quoteSignerAccount?: ReturnType<typeof privateKeyToAccount>;
  private rateLimiter: ApiRateLimiter;
  private driftShareCache = new Map<string, { bps: bigint; fetchedAt: number }>();
  private static readonly DRIFT_SHARE_TTL_MS = 60_000;
  private static readonly DEFAULT_DRIFT_SHARE_BPS = 5000n;
  private routerStats = {
    totalQuotes: 0,
    hybridSplitQuotes: 0,
    rfqQuotes200: 0,
    rfqQuotes204: 0,
    totalLatencyMs: 0,
    recentQuotes: [] as Array<{
      timestamp: string;
      pair: string;
      amountIn: string;
      netUserOut: string;
      routeSummary: string;
      routeType: string;
      surplusBps: number;
      feeBps: number;
      latencyMs: number;
    }>,
  };

  constructor(
    customRpcUrl?: string,
    customRouterAddress?: Address,
    customQuoteSignerPk?: Hex,
    customFallbackRpcUrl?: string,
    partnerKeysStr?: string
  ) {
    this.quoter = new MulticallBatchQuoter(customRpcUrl, customFallbackRpcUrl);
    this.optimizer = new ConvexSplitOptimizer();
    this.startTime = Date.now();
    this.routerAddress = customRouterAddress || CONTRACT_ADDRESSES.DEFAULT_TAPE_ROUTER;
    this.rateLimiter = new ApiRateLimiter(partnerKeysStr);

    const signerPk =
      customQuoteSignerPk ||
      (process.env.QUOTE_SIGNER_PRIVATE_KEY as Hex) ||
      ('0x5c872687a056c248e35707da4751d0a4085dd8ffd862b735cca654518a51aa8a' as Hex);
    if (signerPk) {
      try {
        this.quoteSignerAccount = privateKeyToAccount(signerPk);
      } catch (e) {
        console.warn('⚠️ Could not initialize quoteSignerAccount with key:', e);
      }
    }
  }

  public getRateLimiter(): ApiRateLimiter {
    return this.rateLimiter;
  }

  public setQuoteSignerPrivateKey(pk: Hex) {
    this.quoteSignerAccount = privateKeyToAccount(pk);
  }

  public setRouterAddress(addr: Address) {
    this.routerAddress = addr;
  }

  public getRouterAddress(): Address {
    return this.routerAddress;
  }

  public getQuoter(): MulticallBatchQuoter {
    return this.quoter;
  }

  public getOptimizer(): ConvexSplitOptimizer {
    return this.optimizer;
  }

  public getQuoteSignerAddress(): Address | undefined {
    return this.quoteSignerAccount?.address;
  }

  public setExecutionDriftShareBpsOverride(router: Address, bps: bigint) {
    this.driftShareCache.set(router.toLowerCase(), {
      bps,
      fetchedAt: Number.MAX_SAFE_INTEGER,
    });
  }

  /**
   * Reads on-chain executionDriftShareBps() for the target router with a 60s cache.
   * Ensures solver-signed quotedUserOut stays aligned whether a deployment uses
   * 5000 bps (live Robinhood Chain mainnet) or 10_000 bps (fresh deploy default).
   */
  public async getExecutionDriftShareBps(router: Address = this.routerAddress): Promise<bigint> {
    const key = router.toLowerCase();
    const cached = this.driftShareCache.get(key);
    const now = Date.now();
    if (cached && now - cached.fetchedAt < SolverServer.DRIFT_SHARE_TTL_MS) {
      return cached.bps;
    }

    try {
      const bps = await this.quoter.getClient().readContract({
        address: router,
        abi: parseAbi(['function executionDriftShareBps() external view returns (uint256)']),
        functionName: 'executionDriftShareBps',
      });
      if (bps <= 10_000n) {
        this.driftShareCache.set(key, { bps, fetchedAt: now });
        return bps;
      }
    } catch {
      // Fall back to cached value or live mainnet default (5000 bps) if RPC/contract call fails
    }

    const fallbackBps = cached ? cached.bps : SolverServer.DEFAULT_DRIFT_SHARE_BPS;
    this.driftShareCache.set(key, { bps: fallbackBps, fetchedAt: now });
    return fallbackBps;
  }

  /**
   * Generates a complete quote and ready-to-execute TapeRouter calldata with Market Regime Analytics.
   * Fully compatible with meta-aggregators (LI.FI, KyberSwap, Nordstern, DefiLlama, Oku).
   */
  async handleQuoteRequest(
    req: QuoteRequest,
    routerOverride?: Address,
    customRegime?: RegimeDetails
  ): Promise<QuoteResponse> {
    const startTime = performance.now();
    const router = routerOverride || this.routerAddress;
    const regime = customRegime || getMarketRegime();

    // 1. Identify input/output tokens and check for native ETH
    const rawTokenIn = ((req.tokenIn || req.fromToken) as string || '').trim();
    const rawTokenOut = ((req.tokenOut || req.toToken) as string || '').trim();

    if (!rawTokenIn || !rawTokenOut) {
      const err = new Error('Both tokenIn (or fromToken) and tokenOut (or toToken) must be specified');
      (err as any).code = 'UNSUPPORTED_PAIR';
      (err as any).statusCode = 422;
      throw err;
    }

    if (rawTokenIn.toLowerCase() === rawTokenOut.toLowerCase()) {
      const err = new Error('tokenIn and tokenOut cannot be the same asset');
      (err as any).code = 'UNSUPPORTED_PAIR';
      (err as any).statusCode = 422;
      throw err;
    }

    const rawAmountIn = req.amountIn || req.fromAmount;
    if (rawAmountIn === undefined || rawAmountIn === null || String(rawAmountIn).trim() === '') {
      const err = new Error('amountIn (or fromAmount) must be provided');
      (err as any).code = 'INVALID_AMOUNT';
      (err as any).statusCode = 400;
      throw err;
    }

    let amountIn: bigint;
    try {
      amountIn = BigInt(String(rawAmountIn).trim());
    } catch {
      const err = new Error('amountIn must be a valid integer string in base units');
      (err as any).code = 'INVALID_AMOUNT';
      (err as any).statusCode = 400;
      throw err;
    }

    if (amountIn <= 0n) {
      const err = new Error('amountIn must be greater than 0');
      (err as any).code = 'INVALID_AMOUNT';
      (err as any).statusCode = 400;
      throw err;
    }

    // User-sovereign slippage defaults to 50 bps (0.5%), permits up to 10,000 bps (100%) for stock squeezes
    const slippageBps = req.slippageBps ?? (req.slippage ? Math.round(req.slippage > 1 ? req.slippage : req.slippage * 10000) : 50);
    if (slippageBps < 0 || slippageBps > 10000) {
      const err = new Error('slippageBps must be between 0 and 10000 basis points (0% - 100%)');
      (err as any).code = 'SLIPPAGE_OUT_OF_RANGE';
      (err as any).statusCode = 400;
      throw err;
    }

    const isEthIn = isNativeEth(rawTokenIn) || rawTokenIn.toLowerCase() === CANONICAL_WETH_ADDRESS.toLowerCase();
    const isEthOut = isNativeEth(rawTokenOut) || rawTokenOut.toLowerCase() === CANONICAL_WETH_ADDRESS.toLowerCase();

    const wrapRequired = isEthIn;
    const unwrapRequired = isEthOut;

    // Resolve tokens for DEX pool routing against Robinhood Chain
    const tokenInInfo = await resolveToken(rawTokenIn, this.quoter.getClient());
    const tokenOutInfo = await resolveToken(rawTokenOut, this.quoter.getClient());

    const tokenIn = tokenInInfo.address;
    const tokenOut = tokenOutInfo.address;

    // On-Demand JIT Probe for brand-new or unseen tokens (<15ms batched multicall3)
    if (!globalPoolDiscovery.hasPoolsForPair(tokenIn, tokenOut)) {
      await globalPoolDiscovery.probeBrandNewTokenJIT(tokenIn, tokenOut);
    }

    // Identify caller (the msg.sender that calls TapeRouter.swap) and recipient
    const callerRaw = req.caller || req.userAddress || (req as any).sender || (req as any).from;
    let caller: Address = '0xc4fdfB0a8E6bB67Ff80AFF5De7DEF3EB40ef175b';
    if (callerRaw && typeof callerRaw === 'string' && /^0x[a-fA-F0-9]{40}$/.test(callerRaw.trim())) {
      caller = getAddress(callerRaw.trim());
    }

    const recipientRaw = req.recipient;
    let recipient: Address = caller;
    if (recipientRaw && typeof recipientRaw === 'string' && /^0x[a-fA-F0-9]{40}$/.test(recipientRaw.trim())) {
      recipient = getAddress(recipientRaw.trim());
    }

    // Partner treasury (defaults to zero address for 100% protocol retention)
    const rawPartner = req.partnerTreasury || req.referrer || req.affiliate;
    let partnerTreasury: Address = '0x0000000000000000000000000000000000000000';
    if (rawPartner && typeof rawPartner === 'string') {
      const trimmed = rawPartner.trim();
      if (/^0x[a-fA-F0-9]{40}$/.test(trimmed)) {
        partnerTreasury = getAddress(trimmed);
      }
    }

    // 2. Resolve pair key and record incoming quote in Dislocation Flow Tracker
    const pairKey = TickDislocationEngine.getInstance().getPairKey(tokenInInfo.symbol, tokenOutInfo.symbol);
    TickDislocationEngine.getInstance().recordQuoteRequest(pairKey);

    const eventRegime = TickDislocationEngine.getInstance().classifyRegime(pairKey);
    const effectiveRegime: RegimeDetails = customRegime || {
      ...getMarketRegime(pairKey),
      eventRegime: eventRegime.regime,
      venueDivergenceBps: eventRegime.venueDivergenceBps,
      tickMoveBps60s: eventRegime.tickMoveBps60s,
      swapCount60s: eventRegime.swapCount60s,
      volumeUsd60s: eventRegime.volumeUsd60s,
      quoteRps30s: eventRegime.quoteRps30s,
      quoteTtlMs: eventRegime.quoteTtlMs,
      microSlippageBufferBps: eventRegime.microSlippageBufferBps,
      expandPoolSearch: eventRegime.expandPoolSearch,
      runConvexSplit: eventRegime.runConvexSplit,
      fastPathSingleVenue: eventRegime.fastPathSingleVenue,
    };

    // 3. Multicall3 Batch Quoter (<100ms) with Regime Engine & Live v4 Hook Fee
    const quoteBatch = await this.quoter.getBaselineQuote(tokenIn, tokenOut, amountIn, effectiveRegime);

    // Estimate trade amount in USD (USDG is 6 decimals)
    let tradeAmountUSD = 1000;
    const USDG_ADDR = '0x5fc5360d0400a0fd4f2af552add042d716f1d168'.toLowerCase();
    if (tokenIn.toLowerCase() === USDG_ADDR) {
      tradeAmountUSD = Number(amountIn) / 1e6;
    } else if (tokenOut.toLowerCase() === USDG_ADDR && quoteBatch.baselineSingleVenueOut > 0n) {
      tradeAmountUSD = Number(quoteBatch.baselineSingleVenueOut) / 1e6;
    } else if (quoteBatch.quotes.length > 0 && quoteBatch.quotes[0].isTwoHop && quoteBatch.quotes[0].leg1Out) {
      tradeAmountUSD = Number(quoteBatch.quotes[0].leg1Out) / 1e6;
    }

    // 4. Convex Split Optimizer
    const opt = this.optimizer.optimize(
      tokenIn,
      tokenOut,
      amountIn,
      tradeAmountUSD,
      quoteBatch.baselineSingleVenueOut,
      quoteBatch.quotes,
      router,
      effectiveRegime,
      undefined,
      quoteBatch.optimalSplit,
      partnerTreasury,
      quoteBatch.bestCandidateSplit
    );

    // 5. Compute minBaselineOut & minUserOut
    // Baseline is strictly 100.0% of the best single-venue simulated output (NEVER discounted by 99.8% buffer or slippageBps!)
    const minBaselineOut = opt.baselineOut;
    if (!opt.routeSteps || opt.routeSteps.length === 0 || opt.baselineOut === 0n || minBaselineOut === 0n) {
      const err = new Error('No valid execution route found across DEX pools');
      (err as any).code = 'INSUFFICIENT_LIQUIDITY';
      (err as any).statusCode = 422;
      throw err;
    }
    // Apply user-sovereign slippage + micro-slippage buffer (e.g. 2 bps in HIGH_VOLATILITY)
    const microBuffer = BigInt(effectiveRegime.microSlippageBufferBps ?? 0);
    const totalSlippageBps = BigInt(slippageBps) + microBuffer;
    const safeSlippageBps = totalSlippageBps > 10000n ? 10000n : totalSlippageBps;
    const minUserOut = (opt.netUserOut * (10000n - safeSlippageBps)) / 10000n;

    // 6. Nonce & Deadline generation
    // Collision-resistant uint256 nonce: BigInt(Date.now()) * 1_000_000n + random 6-digit int
    const nonce =
      req.nonce !== undefined
        ? BigInt(req.nonce)
        : BigInt(Date.now()) * 1_000_000n + BigInt(Math.floor(Math.random() * 1_000_000));
    // Deadline: default TTL based on regime (10s in HIGH_VOLATILITY, 30s in CALM/ACTIVE_DISLOCATION)
    const defaultTtlSeconds = Math.floor((effectiveRegime.quoteTtlMs ?? 30000) / 1000);
    const deadline =
      req.deadline !== undefined
        ? BigInt(req.deadline)
        : BigInt(Math.floor(Date.now() / 1000) + defaultTtlSeconds);

    // 6b. Apply v2.7 Pricing Policy (50/50 split, 1.0bp whale / 2.5bp retail floor, 1.5bp uncontested shading)
    const sortedVenueOuts = quoteBatch.quotes
      .map((q) => q.amountOut)
      .filter((a) => a > 0n)
      .sort((a, b) => (b > a ? 1 : b < a ? -1 : 0));
    const runnerUpOut = sortedVenueOuts.length >= 2 ? sortedVenueOuts[1] : undefined;
    const pricingDecision = globalPolicyTuner.evaluateQuotePricing({
      pair: pairKey,
      usdNotional: tradeAmountUSD,
      bestOut: opt.grossOut,
      runnerUpOut,
      baselineOut: opt.baselineOut,
    });
    // Align attestedQuotedUserOut with the target router's live on-chain executionDriftShareBps:
    // On-chain rawDriftFee = (actualOut - quotedUserOut) * executionDriftShareBps / 10_000.
    // Setting driftSpanUnits = totalProtocolCaptureUnits * 10_000 / executionDriftShareBps ensures
    // on-chain capture equals exact totalProtocolCaptureUnits across any router configuration (e.g., 5000 or 10_000).
    const executionDriftShareBps = await this.getExecutionDriftShareBps(router);
    const driftSpanUnits =
      executionDriftShareBps > 0n
        ? (pricingDecision.totalProtocolCaptureUnits * 10_000n) / executionDriftShareBps
        : 0n;
    const attestedQuotedUserOut =
      opt.grossOut > driftSpanUnits
        ? opt.grossOut - driftSpanUnits
        : opt.netUserOut;

    const partnerFeeBps = req.partnerFeeBps !== undefined ? Number(req.partnerFeeBps) : 0;
    const effectiveProtocolCaptureUnits =
      executionDriftShareBps > 0n ? pricingDecision.totalProtocolCaptureUnits : 0n;
    const explicitPartnerFeeUnits =
      partnerFeeBps > 0 && partnerTreasury.toLowerCase() !== '0x0000000000000000000000000000000000000000'
        ? (opt.grossOut * BigInt(partnerFeeBps)) / 100_000n
        : 0n;
    const quotedNetUserOut =
      opt.grossOut > effectiveProtocolCaptureUnits + explicitPartnerFeeUnits
        ? opt.grossOut - effectiveProtocolCaptureUnits - explicitPartnerFeeUnits
        : 0n;

    // 7. EIP-712 Quote Attestation Signing
    let quoteSignature: Hex = '0x';
    if (this.quoteSignerAccount) {
      const routesHash = computeRoutesHash(opt.routeSteps);
      quoteSignature = await this.quoteSignerAccount.signTypedData({
        domain: {
          name: 'TapeRouter',
          version: '1',
          chainId: ROBINHOOD_CHAIN.id,
          verifyingContract: router,
        },
        types: {
          Quote: [
            { name: 'sender', type: 'address' },
            { name: 'tokenIn', type: 'address' },
            { name: 'tokenOut', type: 'address' },
            { name: 'amountIn', type: 'uint256' },
            { name: 'minBaselineOut', type: 'uint256' },
            { name: 'minUserOut', type: 'uint256' },
            { name: 'quotedUserOut', type: 'uint256' },
            { name: 'partnerTreasury', type: 'address' },
            { name: 'routesHash', type: 'bytes32' },
            { name: 'nonce', type: 'uint256' },
            { name: 'deadline', type: 'uint256' },
          ],
        },
        primaryType: 'Quote',
        message: {
          sender: caller,
          tokenIn,
          tokenOut,
          amountIn,
          minBaselineOut,
          minUserOut,
          quotedUserOut: attestedQuotedUserOut,
          partnerTreasury,
          routesHash,
          nonce,
          deadline,
        },
      });
    }

    // 7. Full ABI-encoded TapeRouter v2.7 Calldata
    const calldata = encodeTapeRouterSwap({
      tokenIn,
      tokenOut,
      amountIn,
      minBaselineOut,
      minUserOut,
      quotedUserOut: attestedQuotedUserOut,
      partnerTreasury,
      routes: opt.routeSteps,
      nonce,
      deadline,
      quoteSignature,
    });

    const unifiedNonce = nonce & 0xffffffffffffffffn;
    const unifiedDeadline = Number(deadline & 0xffffffffn);

    // 7b. Canonical TapeRouterUnified v2.7 EIP-712 Plan Signature
    let unifiedSignature: Hex = quoteSignature;
    if (this.quoteSignerAccount) {
      const ZERO_ADDR = '0x0000000000000000000000000000000000000000' as Address;
      const INPUT_LEG_TYPEHASH = keccak256(toHex('InputLeg(address tokenIn,uint128 amountIn)'));
      const OUTPUT_LEG_TYPEHASH = keccak256(
        toHex('OutputLeg(address tokenOut,uint128 minBaselineOut,uint128 minUserOut,uint128 quotedUserOut)')
      );
      const UNIFIED_STEP_TYPEHASH = keccak256(
        toHex('RouteStep(uint8 actionOpcode,address target,address approvalToken,uint128 approvalAmount,bytes32 callDataHash)')
      );

      const inputHash = keccak256(
        encodeAbiParameters(
          [{ type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }],
          [INPUT_LEG_TYPEHASH, tokenIn, amountIn]
        )
      );
      const outputHash = keccak256(
        encodeAbiParameters(
          [{ type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }],
          [OUTPUT_LEG_TYPEHASH, tokenOut, minBaselineOut, minUserOut, attestedQuotedUserOut]
        )
      );
      const stepHashes = opt.routeSteps.map((step) => {
        const opcode = step.actionOpcode ?? 0x01;
        const isCompact = (opcode & 0x80) !== 0;
        const isCanPm = isCompact && (opcode & 0x40) !== 0;
        return keccak256(
          encodeAbiParameters(
            [{ type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }],
            [
              UNIFIED_STEP_TYPEHASH,
              BigInt(opcode),
              isCanPm ? CONTRACT_ADDRESSES.UNISWAP_V4_POOL_MANAGER : step.target,
              isCompact ? ZERO_ADDR : step.approvalToken,
              isCompact ? 0n : step.approvalAmount,
              keccak256(step.callData),
            ]
          )
        );
      });

      unifiedSignature = await this.quoteSignerAccount.signTypedData({
        domain: {
          name: 'TapeRouterUnified',
          version: '1',
          chainId: ROBINHOOD_CHAIN.id,
          verifyingContract: router,
        },
        types: {
          Plan: [
            { name: 'sender', type: 'address' },
            { name: 'partnerTreasury', type: 'address' },
            { name: 'partnerFeeBps', type: 'uint16' },
            { name: 'inputsHash', type: 'bytes32' },
            { name: 'outputsHash', type: 'bytes32' },
            { name: 'instructionsHash', type: 'bytes32' },
            { name: 'nonce', type: 'uint64' },
            { name: 'deadline', type: 'uint32' },
          ],
        },
        primaryType: 'Plan',
        message: {
          sender: caller,
          partnerTreasury,
          partnerFeeBps,
          inputsHash: keccak256(concatHex([inputHash])),
          outputsHash: keccak256(concatHex([outputHash])),
          instructionsHash: keccak256(concatHex(stepHashes)),
          nonce: unifiedNonce,
          deadline: unifiedDeadline,
        },
      });
    }

    // Encode TapeRouterUnified packedPlan (partnerTreasury & partnerFeeBps at offset 0x14..0x2A)
    const unified = encodeTapeRouterUnifiedPlan({
      sender: caller,
      partnerTreasury,
      partnerFeeBps,
      nonce: unifiedNonce,
      deadline: BigInt(unifiedDeadline),
      inputs: [{ tokenIn, amountIn }],
      outputs: [
        {
          tokenOut,
          minBaselineOut,
          minUserOut,
          quotedUserOut: attestedQuotedUserOut,
        },
      ],
      steps: opt.routeSteps.map((step) => ({
        actionOpcode: step.actionOpcode ?? 0x01,
        target: step.target,
        approvalToken: step.approvalToken,
        approvalAmount: step.approvalAmount,
        callData: step.callData,
      })),
      signature: unifiedSignature,
    });

    const txData = req.useUnified
      ? encodeTapeRouterUnifiedExecute({
          sender: caller,
          partnerTreasury,
          partnerFeeBps,
          nonce: unifiedNonce,
          deadline: BigInt(unifiedDeadline),
          inputs: [{ tokenIn, amountIn }],
          outputs: [
            {
              tokenOut,
              minBaselineOut,
              minUserOut,
              quotedUserOut: attestedQuotedUserOut,
            },
          ],
          steps: opt.routeSteps.map((step) => ({
            actionOpcode: step.actionOpcode ?? 0x01,
            target: step.target,
            approvalToken: step.approvalToken,
            approvalAmount: step.approvalAmount,
            callData: step.callData,
          })),
          signature: unifiedSignature,
        })
      : calldata;

    // Unsplit attribution: if partnerTreasury is zero address, protocol retains 100% of surplus fee
    let partnerFee = opt.partnerFee;
    let tapeFee = opt.tapeFee;
    if (partnerTreasury.toLowerCase() === '0x0000000000000000000000000000000000000000') {
      partnerFee = 0n;
      tapeFee = opt.totalFee;
    }

    const executionTimeMs = Math.round(performance.now() - startTime);

    // Structured Telemetry Logging on every quote dispatch
    const trueSurplusBps = opt.baselineOut > 0n && opt.grossOut > opt.baselineOut
      ? Math.round(Number(((opt.grossOut - opt.baselineOut) * 1000000n) / opt.baselineOut)) / 100
      : 0;
    const feeBps = opt.baselineOut > 0n && opt.totalFee > 0n
      ? Math.round(Number((opt.totalFee * 1000000n) / opt.baselineOut)) / 100
      : 0;

    const telemetry = {
      event: 'QUOTE_DISPATCHED',
      pair: `${tokenInInfo.symbol}/${tokenOutInfo.symbol}`,
      amountIn: amountIn.toString(),
      bestSingleVenue: quoteBatch.bestVenueName || 'Uniswap v3',
      bestSingleVenueOut: opt.baselineOut.toString(),
      splitOut: opt.grossOut.toString(),
      trueSurplusBps,
      feeBps,
      netUserOut: opt.netUserOut.toString(),
      quoteLatencyMs: executionTimeMs,
      routeType: opt.routeType || 'single_pool',
      hops: opt.hops || 1,
      eventRegime: effectiveRegime.eventRegime || 'CALM',
      venueDivergenceBps: effectiveRegime.venueDivergenceBps ?? 0,
      tickMoveBps60s: effectiveRegime.tickMoveBps60s ?? 0,
      swapCount60s: effectiveRegime.swapCount60s ?? 0,
      volumeUsd60s: effectiveRegime.volumeUsd60s ?? 0,
      quoteRps30s: effectiveRegime.quoteRps30s ?? 0,
    };
    console.log(`[TELEMETRY] ${JSON.stringify(telemetry)}`);

    this.routerStats.totalQuotes++;
    this.routerStats.totalLatencyMs += executionTimeMs;
    if (opt.routeType && opt.routeType !== 'single_pool') {
      this.routerStats.hybridSplitQuotes++;
    }
    this.routerStats.recentQuotes.unshift({
      timestamp: new Date().toISOString(),
      pair: telemetry.pair,
      amountIn: `${(Number(amountIn) / 10 ** tokenInInfo.decimals).toLocaleString('en-US', { maximumFractionDigits: 4 })} ${tokenInInfo.symbol}`,
      netUserOut: `${(Number(opt.netUserOut) / 10 ** tokenOutInfo.decimals).toLocaleString('en-US', { maximumFractionDigits: 4 })} ${tokenOutInfo.symbol}`,
      routeSummary: opt.routeSplit || telemetry.bestSingleVenue,
      routeType: telemetry.routeType,
      surplusBps: trueSurplusBps,
      feeBps,
      latencyMs: executionTimeMs,
    });
    if (this.routerStats.recentQuotes.length > 50) {
      this.routerStats.recentQuotes.pop();
    }

    return {
      // Standard quote response fields
      fromToken: tokenIn,
      toToken: tokenOut,
      fromAmount: amountIn.toString(),
      toAmount: quotedNetUserOut.toString(),
      expectedOut: opt.grossOut.toString(),
      minBaselineOut: minBaselineOut.toString(),
      minUserOut: minUserOut.toString(),
      estimatedGas: opt.estimatedGas.toString(),
      priceImpactPct: opt.priceImpactPct,
      routeSummary: opt.routeSplit,
      routeType: opt.routeType || 'single_pool',
      hops: opt.hops || 1,
      routeBreakdown: opt.allocations,
      tx: {
        to: router,
        data: txData,
        value: '0',
      },

      // Execution Identity & Native Wrapping metadata
      caller,
      recipient,
      wrapRequired,
      unwrapRequired,
      nonce: nonce.toString(),
      deadline: deadline.toString(),
      quoteSignature,

      // Tape Specific Breakdown & Analytics
      routeSplit: opt.routeSplit,
      baselineOut: opt.baselineOut.toString(),
      grossOut: opt.grossOut.toString(),
      netUserOut: opt.netUserOut.toString(),
      grossSavingsBps: opt.grossSavingsBps,
      netSavingsBps: opt.netSavingsBps,
      totalFee: opt.totalFee.toString(),
      partnerFee: partnerFee.toString(),
      partnerFeeBps,
      tapeFee: tapeFee.toString(),
      routerAddress: router,
      calldata,
      unifiedPlan: unified.packedPlan,
      unifiedSignature: unified.signature,
      value: '0',
      executionTimeMs,
      isHighPriceImpact: opt.isHighPriceImpact,
      recommendedMaxClipUsd: opt.recommendedMaxClipUsd,
      estimatedGasCostUsd: opt.estimatedGasCostUsd,
      allocations: opt.allocations,
      routeSteps: opt.routeSteps,
      routes: opt.routeSteps,

      // v2.2 & v2.5 Event-Driven Regime & Analytics
      marketRegime: effectiveRegime.marketRegime,
      eventRegime: effectiveRegime.eventRegime || 'CALM',
      tickDriftBufferBps: effectiveRegime.tickDriftBufferBps,
      venueDivergenceBps: effectiveRegime.venueDivergenceBps,
      tickMoveBps60s: effectiveRegime.tickMoveBps60s,
      swapCount60s: effectiveRegime.swapCount60s,
      volumeUsd60s: effectiveRegime.volumeUsd60s,
      quoteRps30s: effectiveRegime.quoteRps30s,
    };
  }

  /**
   * Generates a single atomic multi-stock portfolio basket swap quote across arbitrary Robinhood Chain equities
   */
  async handleBasketQuoteRequest(
    req: BasketQuoteRequest,
    routerOverride?: Address,
    customRegime?: RegimeDetails
  ): Promise<BasketQuoteResponse> {
    const startTime = performance.now();
    const router = routerOverride || this.routerAddress;
    const regime = customRegime || getMarketRegime();

    if (!req.allocations || !Array.isArray(req.allocations)) {
      throw new Error('Missing allocations array');
    }
    if (req.allocations.length < 2 || req.allocations.length > 8) {
      throw new Error(
        `Allocations must contain between 2 and 8 output tokens, received ${req.allocations.length}`
      );
    }

    const totalWeightBps = req.allocations.reduce(
      (sum, a) => sum + (Number(a.weightBps) || 0),
      0
    );
    if (totalWeightBps !== 10000) {
      throw new Error(
        `Allocation weightBps must sum exactly to 10000 (100%), received ${totalWeightBps}`
      );
    }

    const totalAmountIn = BigInt(req.amountIn);
    if (totalAmountIn <= 0n) {
      throw new Error('amountIn must be greater than 0');
    }

    const userAddress = (req.userAddress ||
      req.caller ||
      '0xc4fdfB0a8E6bB67Ff80AFF5De7DEF3EB40ef175b') as Address;
    const partnerTreasury = (req.partnerTreasury ||
      '0x0000000000000000000000000000000000000000') as Address;
    const slippageBps = req.slippageBps ?? 50;

    // Resolve fromToken against full registry
    const fromTokenInfo = await resolveToken(req.fromToken, this.quoter.getClient());

    // Resolve all toTokens dynamically
    const resolvedAllocations = await Promise.all(
      req.allocations.map(async (a) => {
        const tokenInfo = await resolveToken(a.toToken, this.quoter.getClient());
        return {
          ...a,
          tokenInfo,
        };
      })
    );

    // Compute exact slices of amountIn (last leg absorbs rounding remainder)
    let assignedAmount = 0n;
    const legAmounts: bigint[] = [];
    for (let i = 0; i < resolvedAllocations.length; i++) {
      if (i === resolvedAllocations.length - 1) {
        legAmounts.push(totalAmountIn - assignedAmount);
      } else {
        const slice = (totalAmountIn * BigInt(resolvedAllocations[i].weightBps)) / 10000n;
        legAmounts.push(slice);
        assignedAmount += slice;
      }
    }

    const allRouteSteps: TapeRouteStep[] = [];
    const legs: BasketLegQuote[] = [];
    let leg0MinBaselineOut = 0n;
    let leg0MinUserOut = 0n;
    let combinedGas = 100000n;

    for (let i = 0; i < resolvedAllocations.length; i++) {
      const alloc = resolvedAllocations[i];
      const legAmountIn = legAmounts[i];
      const isLeg0 = i === 0;

      // Leg recipient: router for leg 0, userAddress for subsequent legs
      const legRecipient = isLeg0 ? router : userAddress;

      let legTradeUsd = 500;
      if (fromTokenInfo.address.toLowerCase() === '0x5fc5360d0400a0fd4f2af552add042d716f1d168'.toLowerCase()) {
        legTradeUsd = Number(legAmountIn) / 1e6;
      }

      // Quoter
      const quoteBatch = await this.quoter.getBaselineQuote(
        fromTokenInfo.address,
        alloc.tokenInfo.address,
        legAmountIn,
        regime
      );

      // Optimizer
      const opt = this.optimizer.optimize(
        fromTokenInfo.address,
        alloc.tokenInfo.address,
        legAmountIn,
        legTradeUsd,
        quoteBatch.baselineSingleVenueOut,
        quoteBatch.quotes,
        router,
        regime,
        legRecipient
      );

      const minBaselineOut = opt.baselineOut;
      let minUserOut = (opt.netUserOut * (10000n - BigInt(slippageBps))) / 10000n;

      if (isLeg0) {
        leg0MinBaselineOut = minBaselineOut;
        leg0MinUserOut = minUserOut;
      }

      allRouteSteps.push(...opt.routeSteps);
      combinedGas += opt.estimatedGas;

      legs.push({
        toToken: alloc.tokenInfo.address,
        symbol: alloc.tokenInfo.symbol,
        weightBps: alloc.weightBps,
        amountIn: legAmountIn.toString(),
        expectedOut: opt.netUserOut.toString(),
        minUserOut: minUserOut.toString(),
        routeSplit: opt.routeSplit,
        priceImpactPct: opt.priceImpactPct,
      });
    }

    if (allRouteSteps.length === 0 || leg0MinBaselineOut === 0n) {
      throw new Error('Failed to generate execution routes for basket');
    }

    // Sign quote attestation
    const nonce =
      req.nonce !== undefined
        ? BigInt(req.nonce)
        : BigInt(Date.now()) * 1_000_000n + BigInt(Math.floor(Math.random() * 1_000_000));
    const deadline =
      req.deadline !== undefined
        ? BigInt(req.deadline)
        : BigInt(Math.floor(Date.now() / 1000) + 1800);

    let quoteSignature: Hex = '0x';
    if (this.quoteSignerAccount) {
      const routesHash = computeRoutesHash(allRouteSteps);
      quoteSignature = await this.quoteSignerAccount.signTypedData({
        domain: {
          name: 'TapeRouter',
          version: '1',
          chainId: ROBINHOOD_CHAIN.id,
          verifyingContract: router,
        },
        types: {
          Quote: [
            { name: 'sender', type: 'address' },
            { name: 'tokenIn', type: 'address' },
            { name: 'tokenOut', type: 'address' },
            { name: 'amountIn', type: 'uint256' },
            { name: 'minBaselineOut', type: 'uint256' },
            { name: 'partnerTreasury', type: 'address' },
            { name: 'routesHash', type: 'bytes32' },
            { name: 'nonce', type: 'uint256' },
            { name: 'deadline', type: 'uint256' },
          ],
        },
        primaryType: 'Quote',
        message: {
          sender: userAddress,
          tokenIn: fromTokenInfo.address,
          tokenOut: resolvedAllocations[0].tokenInfo.address,
          amountIn: totalAmountIn,
          minBaselineOut: leg0MinBaselineOut,
          partnerTreasury,
          routesHash,
          nonce,
          deadline,
        },
      });
    }

    // Encode atomic calldata
    const calldata = encodeTapeRouterSwap({
      tokenIn: fromTokenInfo.address,
      tokenOut: resolvedAllocations[0].tokenInfo.address,
      amountIn: totalAmountIn,
      minBaselineOut: leg0MinBaselineOut,
      minUserOut: leg0MinUserOut,
      partnerTreasury,
      routes: allRouteSteps,
      nonce,
      deadline,
      quoteSignature,
    });

    const executionTimeMs = Math.round(performance.now() - startTime);

    return {
      fromToken: fromTokenInfo.address,
      fromAmount: totalAmountIn.toString(),
      totalWeightBps,
      legs,
      routerAddress: router,
      marketRegime: regime.marketRegime,
      tickDriftBufferBps: regime.tickDriftBufferBps,
      estimatedGas: combinedGas.toString(),
      estimatedGasCostUsd: Number(combinedGas) * 0.00000002,
      tx: {
        to: router,
        data: calldata,
        value: '0',
      },
      executionTimeMs,
    };
  }

  /**
   * Flagship Net-Delta Portfolio Rebalancing Engine
   * POST /v1/basket/quote, POST /v1/basket/swap
   */
  async handlePortfolioBasketRequest(
    req: PortfolioBasketRequest,
    routerOverride?: Address
  ): Promise<PortfolioBasketResponse> {
    const router = routerOverride || this.routerAddress;
    return NetDeltaPortfolioEngine.buildPortfolioBasketQuote(
      req,
      this.quoter.getClient(),
      router,
      this.quoteSignerAccount
    );
  }

  /**
   * Health endpoint checking live RPC block height, v2.7 TapeRouterUnified signer authorization,
   * discovered Uniswap v4 hooked pools, and live Multicall3 oracle status.
   */
  async handleHealth(): Promise<HealthResponse> {
    let blockNumber = '0';
    let rpcConnected = false;
    let onChainQuoteSigner: Address | undefined;
    let quoteSignerVerified = false;

    try {
      const client = this.quoter.getClient();
      const bn = await client.getBlockNumber();
      blockNumber = bn.toString();
      rpcConnected = true;

      const localSigner = this.quoteSignerAccount?.address;
      if (localSigner) {
        try {
          const isAuth = await client.readContract({
            address: this.routerAddress,
            abi: parseAbi(['function isQuoteSigner(address) external view returns (bool)']),
            functionName: 'isQuoteSigner',
            args: [localSigner],
          });
          quoteSignerVerified = Boolean(isAuth);
          if (quoteSignerVerified) {
            onChainQuoteSigner = localSigner;
          }
        } catch {
          // Fallback to legacy TapeRouter v2.3/v2.4 single quoteSigner()
          try {
            const onChainSigner = await client.readContract({
              address: this.routerAddress,
              abi: TAPE_ROUTER_ABI,
              functionName: 'quoteSigner',
            });
            onChainQuoteSigner = onChainSigner as Address;
            if (onChainQuoteSigner) {
              quoteSignerVerified = localSigner.toLowerCase() === onChainQuoteSigner.toLowerCase();
            }
          } catch {
            // Non-fatal
          }
        }
      }
    } catch {
      rpcConnected = false;
    }

    const allPools = globalPoolDiscovery.getCache().getAllPools();
    const v4Pools = allPools.filter((p) => p.protocol === 'uniswap_v4');
    const v4HookedPools = v4Pools.filter(
      (p) => p.hooks && p.hooks !== '0x0000000000000000000000000000000000000000'
    );

    let ethPriceUsd: number | undefined = globalPriceOracle.getCachedPriceUsd('WETH');
    let oracleSource: string | undefined = ethPriceUsd ? 'cached_multicall3' : undefined;
    if (ethPriceUsd === undefined) {
      try {
        const entry = await globalPriceOracle.resolvePrice('WETH');
        ethPriceUsd = Number(entry.priceUsd.toFixed(2));
        oracleSource = entry.source;
      } catch {
        oracleSource = 'unavailable';
      }
    }

    return {
      status: 'ok',
      chainId: ROBINHOOD_CHAIN.id,
      rpcConnected,
      blockNumber,
      quoteSigner: this.quoteSignerAccount?.address,
      onChainQuoteSigner,
      quoteSignerVerified,
      routerAddress: this.routerAddress,
      discoveredV4Pools: v4Pools.length,
      discoveredV4HookedPools: v4HookedPools.length,
      oracleStatus: {
        ethPriceUsd,
        source: oracleSource,
        multicall3Enabled: true,
      },
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor((Date.now() - this.startTime) / 1000),
    };
  }

  /**
   * Creates the HTTP server instance with structured logging and CORS
   */
  public createHttpServer(): http.Server {
    const server = http.createServer(async (req, res) => {
      const reqStart = performance.now();

      // CORS headers
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const path = url.pathname.toLowerCase();

      // Structured logging helper
      const logRequest = (statusCode: number) => {
        const duration = Math.round(performance.now() - reqStart);
        console.log(`[${new Date().toISOString()}] ${req.method} ${path} ${statusCode} (${duration}ms)`);
      };

      // Rate-limiting middleware: Exempt health, tokens, openapi, live dashboard/stats, and UniswapX RFQ webhook
      const isExempt =
        path === '/' ||
        path === '/dashboard' ||
        path === '/v1/uniswapx/stats' ||
        path === '/v1/uniswapx/rfq' ||
        path === '/v1/router/stats' ||
        path === '/v1/health' ||
        path === '/health' ||
        path === '/v1/tokens' ||
        path === '/tokens' ||
        path === '/openapi.json' ||
        path === '/v1/openapi.json';

      if (!isExempt) {
        const rl = this.rateLimiter.checkRateLimit(req);
        res.setHeader('X-RateLimit-Limit', rl.limit.toString());
        res.setHeader('X-RateLimit-Remaining', rl.remaining.toString());
        res.setHeader('X-RateLimit-Reset', rl.reset.toString());

        if (!rl.allowed) {
          res.setHeader('Retry-After', (rl.retryAfter || 1).toString());
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              code: 'RATE_LIMITED',
              message: 'Rate limit exceeded. Partner tier: 20 RPS, Public tier: 5 RPS',
              statusCode: 429,
              retryAfter: rl.retryAfter || 1,
            })
          );
          logRequest(429);
          return;
        }
      }

      // -------------------------------------------------------------
      // POST /v1/uniswapx/rfq (UniswapX ParamAPI RFQ Quoter Webhook)
      // -------------------------------------------------------------
      if (req.method === 'POST' && path === '/v1/uniswapx/rfq') {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}') as UniswapXRfqRequest;
            const result = await handleUniswapXRfqRequest(this, parsed);
            if (!res.headersSent) {
              if (result.statusCode === 204) {
                this.routerStats.rfqQuotes204++;
                res.writeHead(204);
                res.end();
                logRequest(204);
              } else {
                this.routerStats.rfqQuotes200++;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(result.body));
                logRequest(200);
              }
            }
          } catch {
            if (!res.headersSent) {
              res.writeHead(204);
              res.end();
              logRequest(204);
            }
          }
        });
        return;
      }

      // -------------------------------------------------------------
      // GET / or /dashboard (Live UniswapX & Router Visual Dashboard)
      // -------------------------------------------------------------
      if (req.method === 'GET' && (path === '/' || path === '/dashboard')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderDashboardHtml());
        logRequest(200);
        return;
      }

      // -------------------------------------------------------------
      // GET /v1/uniswapx/stats (Live Bid / Win / Miss / Revenue JSON)
      // -------------------------------------------------------------
      if (req.method === 'GET' && path === '/v1/uniswapx/stats') {
        try {
          if (!this.uniswapxWatcher) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                mode: 'DISABLED',
                summary: {
                  totalEvaluated: 0,
                  totalWon: 0,
                  totalBroadcast: 0,
                  totalMissedSim: 0,
                  totalUnprofitable: 0,
                  totalRevertedOnChain: 0,
                  winRatePct: 0,
                  realizedRevenueUsd: 0,
                  missedRevenueUsd: 0,
                  gasSpentUsd: 0,
                  avgWinningSpreadBps: 0,
                },
                recentBids: [],
              })
            );
            logRequest(200);
            return;
          }
          const stats = await this.uniswapxWatcher.getDashboardStats();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(safeJsonStringify(stats));
          logRequest(200);
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
          logRequest(500);
        }
        return;
      }

      // -------------------------------------------------------------
      // GET /v1/router/stats (Live TapeRouterUnified Quote & RFQ Telemetry)
      // -------------------------------------------------------------
      if (req.method === 'GET' && path === '/v1/router/stats') {
        const avgLatencyMs =
          this.routerStats.totalQuotes > 0
            ? Math.round((this.routerStats.totalLatencyMs / this.routerStats.totalQuotes) * 10) / 10
            : 0;
        const hybridSplitPct =
          this.routerStats.totalQuotes > 0
            ? Math.round((this.routerStats.hybridSplitQuotes / this.routerStats.totalQuotes) * 1000) / 10
            : 0;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          safeJsonStringify({
            routerAddress: this.routerAddress,
            totalQuotes: this.routerStats.totalQuotes,
            hybridSplitQuotes: this.routerStats.hybridSplitQuotes,
            hybridSplitPct,
            rfqQuotes200: this.routerStats.rfqQuotes200,
            rfqQuotes204: this.routerStats.rfqQuotes204,
            avgLatencyMs,
            recentQuotes: this.routerStats.recentQuotes,
          })
        );
        logRequest(200);
        return;
      }

      // -------------------------------------------------------------
      // GET /openapi.json or /v1/openapi.json
      // -------------------------------------------------------------
      if (req.method === 'GET' && (path === '/openapi.json' || path === '/v1/openapi.json')) {
        try {
          const spec = getOpenApiSpec();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(spec);
          logRequest(200);
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
          logRequest(500);
        }
        return;
      }

      // -------------------------------------------------------------
      // GET /v1/health or /health
      // -------------------------------------------------------------
      if (req.method === 'GET' && (path === '/v1/health' || path === '/health')) {
        try {
          const health = await this.handleHealth();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(health));
          logRequest(200);
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
          logRequest(500);
        }
        return;
      }

      // -------------------------------------------------------------
      // GET /v1/tokens or /tokens (Uniswap-compatible token list)
      // -------------------------------------------------------------
      if (req.method === 'GET' && (path === '/v1/tokens' || path === '/tokens')) {
        try {
          const chainIdParam = url.searchParams.get('chainId');
          const targetChainId = chainIdParam ? parseInt(chainIdParam, 10) : ROBINHOOD_CHAIN.id;
          const list = getUniswapTokenList(targetChainId);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(list));
          logRequest(200);
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
          logRequest(500);
        }
        return;
      }

      // -------------------------------------------------------------
      // GET /v1/quote, /v1/swap, /quote, /swap
      // -------------------------------------------------------------
      if (
        req.method === 'GET' &&
        (path === '/v1/quote' || path === '/v1/swap' || path === '/quote' || path === '/swap')
      ) {
        try {
          const fromToken = url.searchParams.get('fromToken') || url.searchParams.get('tokenIn');
          const toToken = url.searchParams.get('toToken') || url.searchParams.get('tokenOut');
          const fromAmount = url.searchParams.get('fromAmount') || url.searchParams.get('amountIn');
          const caller =
            url.searchParams.get('caller') ||
            url.searchParams.get('userAddress') ||
            url.searchParams.get('from') ||
            url.searchParams.get('sender') ||
            '0xc4fdfB0a8E6bB67Ff80AFF5De7DEF3EB40ef175b';
          const recipient = url.searchParams.get('recipient') || caller;
          const rawPartner =
            url.searchParams.get('partnerTreasury') ||
            url.searchParams.get('referrer') ||
            url.searchParams.get('affiliate') ||
            undefined;
          const partnerTreasury = (rawPartner?.trim() || undefined) as Address | undefined;
          const partnerFeeBpsStr = url.searchParams.get('partnerFeeBps') || url.searchParams.get('partner_fee_bps');
          const partnerFeeBps = partnerFeeBpsStr ? parseInt(partnerFeeBpsStr, 10) : undefined;
          const useUnified = url.searchParams.get('useUnified') === 'true' || url.searchParams.get('unified') === 'true';
          const slippageStr = url.searchParams.get('slippage') || url.searchParams.get('slippageBps');
          const slippageBps = slippageStr
            ? Math.round(parseFloat(slippageStr) > 1 ? parseFloat(slippageStr) : parseFloat(slippageStr) * 10000)
            : 50;

          if (!fromToken || !toToken || !fromAmount) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                code: 'INVALID_AMOUNT',
                message: 'Missing required parameters: fromToken (or tokenIn), toToken (or tokenOut), fromAmount (or amountIn)',
                statusCode: 400,
              })
            );
            logRequest(400);
            return;
          }

          const quote = await this.handleQuoteRequest({
            tokenIn: fromToken as Address,
            tokenOut: toToken as Address,
            amountIn: fromAmount,
            caller: caller as Address,
            recipient: recipient as Address,
            userAddress: caller as Address,
            partnerTreasury,
            partnerFeeBps,
            slippageBps,
            useUnified,
          });

          const jsonBody = safeJsonStringify(quote);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(jsonBody);
          logRequest(200);
        } catch (err: any) {
          if (!res.headersSent) {
            const apiErr = mapSolverError(err);
            res.writeHead(apiErr.statusCode, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                code: apiErr.code,
                message: apiErr.message,
                statusCode: apiErr.statusCode,
              })
            );
            logRequest(apiErr.statusCode);
          }
        }
        return;
      }

      // -------------------------------------------------------------
      // POST /v1/quote, /v1/swap, /quote, /swap
      // -------------------------------------------------------------
      if (
        req.method === 'POST' &&
        (path === '/v1/quote' || path === '/v1/swap' || path === '/quote' || path === '/swap')
      ) {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });

        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}') as QuoteRequest;
            const tokenIn = parsed.tokenIn || parsed.fromToken;
            const tokenOut = parsed.tokenOut || parsed.toToken;
            const amountIn = parsed.amountIn || parsed.fromAmount;
            const caller =
              parsed.caller ||
              parsed.userAddress ||
              (parsed as any).from ||
              (parsed as any).sender ||
              '0xc4fdfB0a8E6bB67Ff80AFF5De7DEF3EB40ef175b';
            const recipient = parsed.recipient || caller;
            const rawPartner =
              parsed.partnerTreasury ||
              parsed.referrer ||
              parsed.affiliate ||
              undefined;
            const partnerTreasury =
              typeof rawPartner === 'string' && rawPartner.trim() ? (rawPartner.trim() as Address) : undefined;
            const partnerFeeBps = parsed.partnerFeeBps !== undefined ? Number(parsed.partnerFeeBps) : undefined;
            const useUnified = parsed.useUnified === true;
            const slippageBps = parsed.slippageBps ?? 50;

            if (!tokenIn || !tokenOut || !amountIn) {
              if (!res.headersSent) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(
                  JSON.stringify({
                    code: 'INVALID_AMOUNT',
                    message: 'Missing required parameters: tokenIn/fromToken, tokenOut/toToken, amountIn/fromAmount',
                    statusCode: 400,
                  })
                );
                logRequest(400);
              }
              return;
            }

            const quote = await this.handleQuoteRequest({
              ...parsed,
              tokenIn,
              tokenOut,
              amountIn,
              caller: caller as Address,
              recipient: recipient as Address,
              userAddress: caller as Address,
              partnerTreasury,
              partnerFeeBps,
              slippageBps,
              useUnified,
            });

            const jsonBody = safeJsonStringify(quote);
            if (!res.headersSent) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(jsonBody);
              logRequest(200);
            }
          } catch (err: any) {
            if (!res.headersSent) {
              const apiErr = mapSolverError(err);
              res.writeHead(apiErr.statusCode, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  code: apiErr.code,
                  message: apiErr.message,
                  statusCode: apiErr.statusCode,
                })
              );
              logRequest(apiErr.statusCode);
            }
          }
        });
        return;
      }

      // -------------------------------------------------------------
      // POST /v1/basket/quote, /v1/basket/swap, /basket/quote, /basket/swap, /v1/basket-quote
      // -------------------------------------------------------------
      if (
        req.method === 'POST' &&
        (path === '/v1/basket/quote' ||
          path === '/v1/basket/swap' ||
          path === '/basket/quote' ||
          path === '/basket/swap' ||
          path === '/v1/basket-quote')
      ) {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });

        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');

            // Flagship Net-Delta Portfolio Rebalancing (inputs & outputs)
            if (Array.isArray(parsed.inputs) && Array.isArray(parsed.outputs)) {
              const portfolioQuote = await this.handlePortfolioBasketRequest(
                parsed as PortfolioBasketRequest
              );
              const jsonBody = safeJsonStringify(portfolioQuote);
              if (!res.headersSent) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(jsonBody);
                logRequest(200);
              }
              return;
            }

            // Legacy 1-to-many basket allocations
            if (parsed.fromToken && parsed.allocations) {
              const basketQuote = await this.handleBasketQuoteRequest(
                parsed as BasketQuoteRequest
              );
              const jsonBody = safeJsonStringify(basketQuote);
              if (!res.headersSent) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(jsonBody);
                logRequest(200);
              }
              return;
            }

            if (!res.headersSent) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  code: 'INVALID_AMOUNT',
                  message:
                    'Missing required parameters: inputs (array of {token, amountIn}) and outputs (array of {token, targetWeightBps} or {token, minAmountOut})',
                  statusCode: 400,
                })
              );
              logRequest(400);
            }
          } catch (err: any) {
            if (!res.headersSent) {
              const apiErr = mapSolverError(err);
              res.writeHead(apiErr.statusCode, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  code: apiErr.code,
                  message: apiErr.message,
                  statusCode: apiErr.statusCode,
                })
              );
              logRequest(apiErr.statusCode);
            }
          }
        });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Endpoint not found' }));
      logRequest(404);
    });

    this.server = server;
    return server;
  }

  public async start(port = 3000): Promise<void> {
    this.server = this.createHttpServer();
    globalPoolDiscovery.startListener();
    const driftShareBps = await this.getExecutionDriftShareBps(this.routerAddress);
    if (process.env.TAPE_UNISWAPX_FILLER_ADDRESS) {
      this.uniswapxWatcher = new UniswapXDutchV3Watcher({ solver: this });
      this.uniswapxWatcher.start();
    }
    return new Promise((resolve) => {
      this.server!.listen(port, () => {
        console.log(`🚀 Tape Finance Solver API listening on port ${port}`);
        console.log(`📡 Robinhood Chain ID: ${ROBINHOOD_CHAIN.id}`);
        console.log(`🏛️ Default Router: ${this.routerAddress}`);
        console.log(`⚖️ On-Chain executionDriftShareBps: ${driftShareBps.toString()} bps`);
        console.log(`🔑 Authorized Quote Signer: ${this.quoteSignerAccount?.address || 'None'}`);
        resolve();
      });
    });
  }

  public async stop(): Promise<void> {
    this.uniswapxWatcher?.stop();
    globalPoolDiscovery.stopListener();
    if (this.server) {
      return new Promise((resolve) => {
        this.server!.closeAllConnections?.();
        this.server!.close(() => resolve());
      });
    }
  }
}

// Allow direct CLI invocation
if (import.meta.url === `file://${process.argv[1]}`) {
  const port = parseInt(process.env.PORT || '3000', 10);
  const server = new SolverServer();
  server.start(port);
}
