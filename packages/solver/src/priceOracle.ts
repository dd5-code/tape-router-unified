/**
 * Live On-Chain Price Oracle Resolver (Robinhood Chain 4663 / Multi-Chain)
 *
 * Eliminates hardcoded ETH ($3,150 / $3,500) and token USD price constants across
 * solver quoting, gas-in-USD comparisons, portfolio net-delta valuation, and
 * `$0.01`-equivalent `minDriftThreshold` calibration.
 *
 * Resolution hierarchy (30s TTL cache per token):
 *   1. Stablecoin peg (`USDG` / `USDC` = $1.00)
 *   2. On-chain Chainlink `AggregatorV3Interface.latestRoundData()`
 *      (verifies `answer > 0` and fresh `updatedAt` within staleness threshold)
 *   3. Deepest live on-chain `<TOKEN>/USDG` pool pricing via Uniswap v3 QuoterV2
 *      and Uniswap v4 Quoter (`0x8dc178ef...`)
 */

import {
  formatUnits,
  getAddress,
  parseAbi,
  type Address,
  type PublicClient,
} from 'viem';
import {
  CONTRACT_ADDRESSES,
  UNISWAP_V3_QUOTER_V2_ABI,
  createRobinhoodClient,
} from './config.js';
import { ROBINHOOD_CHAIN_TOKENS, resolveToken } from './tokens.js';

const USDG_ADDRESS = ROBINHOOD_CHAIN_TOKENS.USDG.address;
const WETH_ADDRESS = ROBINHOOD_CHAIN_TOKENS.WETH.address;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as Address;

const AGGREGATOR_V3_ABI = parseAbi([
  'function decimals() external view returns (uint8)',
  'function latestRoundData() external view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
]);

const V4_QUOTER_LIVE_ABI = parseAbi([
  'function quoteExactInputSingle(((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, bool zeroForOne, uint128 exactAmount, bytes hookData)) external returns (uint256 amountOut, uint256 gasEstimate)',
]);

const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_MAX_STALENESS_SEC = 3_600; // 1 hour

export interface LivePriceEntry {
  priceUsd: number;
  source: 'stablecoin_peg' | 'chainlink' | 'uniswap_v3_pool' | 'uniswap_v4_pool';
  fetchedAtMs: number;
}

export class LivePriceOracle {
  private readonly client: PublicClient;
  private readonly cache = new Map<string, LivePriceEntry>();
  private readonly chainlinkFeeds = new Map<string, Address>();
  private readonly cacheTtlMs: number;
  private readonly maxStalenessSec: number;

  constructor(
    client?: PublicClient,
    options?: {
      cacheTtlMs?: number;
      maxStalenessSec?: number;
      chainlinkFeeds?: Record<string, Address>;
    }
  ) {
    this.client = client ?? createRobinhoodClient();
    this.cacheTtlMs = options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.maxStalenessSec = options?.maxStalenessSec ?? DEFAULT_MAX_STALENESS_SEC;

    // Load optional Chainlink feeds from env (`CHAINLINK_FEEDS_JSON` or `CHAINLINK_<SYM>_USD_FEED`)
    if (process.env.CHAINLINK_FEEDS_JSON) {
      try {
        const parsed = JSON.parse(process.env.CHAINLINK_FEEDS_JSON) as Record<string, string>;
        for (const [k, v] of Object.entries(parsed)) {
          if (v && v.startsWith('0x') && v.length === 42) {
            this.chainlinkFeeds.set(k.toUpperCase(), getAddress(v));
          }
        }
      } catch {
        // Ignore malformed optional JSON
      }
    }
    for (const [envKey, envVal] of Object.entries(process.env)) {
      const m = envKey.match(/^CHAINLINK_([A-Z0-9]+)_USD_FEED$/);
      if (m && envVal && envVal.startsWith('0x') && envVal.length === 42) {
        this.chainlinkFeeds.set(m[1].toUpperCase(), getAddress(envVal));
      }
    }
    if (options?.chainlinkFeeds) {
      for (const [k, v] of Object.entries(options.chainlinkFeeds)) {
        this.chainlinkFeeds.set(k.toUpperCase(), getAddress(v));
      }
    }
  }

  public registerChainlinkFeed(symbolOrAddress: string, feedAddress: Address): void {
    this.chainlinkFeeds.set(symbolOrAddress.toUpperCase(), getAddress(feedAddress));
  }

  public clearCache(): void {
    this.cache.clear();
  }

  /**
   * Returns cached live USD price synchronously if available, or undefined on cold cache.
   */
  public getCachedPriceUsd(tokenOrSymbol: string): number | undefined {
    const key = this.normalizeCacheKey(tokenOrSymbol);
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.fetchedAtMs <= this.cacheTtlMs) {
      return hit.priceUsd;
    }
    return undefined;
  }

  /**
   * Resolves live USD price for ETH / WETH from Chainlink or deepest on-chain WETH/USDG pool.
   */
  public async getEthPriceUsd(): Promise<number> {
    const entry = await this.resolvePrice('WETH');
    return entry.priceUsd;
  }

  /**
   * Resolves live USD price for any token symbol or address.
   */
  public async getTokenPriceUsd(tokenOrSymbol: string): Promise<number> {
    const entry = await this.resolvePrice(tokenOrSymbol);
    return entry.priceUsd;
  }

  public async resolvePrice(tokenOrSymbol: string): Promise<LivePriceEntry> {
    const trimmed = tokenOrSymbol.trim();
    const upper = trimmed.toUpperCase();

    // 1. Stablecoin peg
    if (
      upper === 'USDG' ||
      upper === 'USDC' ||
      trimmed.toLowerCase() === USDG_ADDRESS.toLowerCase()
    ) {
      return { priceUsd: 1.0, source: 'stablecoin_peg', fetchedAtMs: Date.now() };
    }

    const cacheKey = this.normalizeCacheKey(trimmed);
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAtMs <= this.cacheTtlMs) {
      return cached;
    }

    const resolved = await resolveToken(trimmed).catch(() => undefined);
    const tokenAddr: Address =
      upper === 'ETH' || trimmed === ZERO_ADDRESS
        ? WETH_ADDRESS
        : resolved?.address ?? (trimmed.startsWith('0x') ? getAddress(trimmed) : WETH_ADDRESS);
    const tokenDecimals =
      upper === 'ETH' || trimmed === ZERO_ADDRESS ? 18 : resolved?.decimals ?? 18;
    const symKey = (resolved?.symbol ?? upper).toUpperCase();

    // 2. Try on-chain Chainlink AggregatorV3Interface feed if configured
    const feedAddr =
      this.chainlinkFeeds.get(symKey) ??
      this.chainlinkFeeds.get(tokenAddr.toUpperCase()) ??
      (symKey === 'WETH' ? this.chainlinkFeeds.get('ETH') : undefined);

    if (feedAddr) {
      const clPrice = await this.readChainlinkUsd(feedAddr);
      if (clPrice !== undefined && clPrice > 0) {
        const entry: LivePriceEntry = {
          priceUsd: clPrice,
          source: 'chainlink',
          fetchedAtMs: Date.now(),
        };
        this.cache.set(cacheKey, entry);
        return entry;
      }
    }

    // 3. Fallback: live deepest on-chain <TOKEN>/USDG pool pricing (Uniswap v3 + v4)
    const poolEntry = await this.readOnChainPoolUsd(tokenAddr, tokenDecimals, symKey === 'WETH');
    if (poolEntry && poolEntry.priceUsd > 0) {
      this.cache.set(cacheKey, poolEntry);
      return poolEntry;
    }

    throw new Error(
      `LivePriceOracle: unable to resolve live USD price for ${tokenOrSymbol} (${tokenAddr}) from Chainlink or on-chain pools`
    );
  }

  /**
   * Computes exact `$0.01`-equivalent `minDriftThreshold` wei dynamically from live on-chain price.
   */
  public async computeMinDriftThresholdWei(
    tokenOrSymbol: string,
    decimals: number,
    targetUsd = 0.01
  ): Promise<bigint> {
    const priceUsd = await this.getTokenPriceUsd(tokenOrSymbol);
    const tokenAmount = targetUsd / priceUsd;
    const raw = Math.max(1, Math.round(tokenAmount * 10 ** decimals));
    return BigInt(raw);
  }

  /**
   * Computes live gas cost in USD using live `eth_gasPrice` and live `getEthPriceUsd()`.
   */
  public async computeGasCostUsd(
    gasUnits: number,
    overrideGasPriceWei?: bigint
  ): Promise<{ gasCostUsd: number; gasPriceGwei: number; ethPriceUsd: number }> {
    const [ethPriceUsd, gasPriceWei] = await Promise.all([
      this.getEthPriceUsd(),
      overrideGasPriceWei !== undefined
        ? Promise.resolve(overrideGasPriceWei)
        : this.client.getGasPrice(),
    ]);
    const gasPriceGwei = Number(gasPriceWei) / 1e9;
    const ethCost = (gasUnits * Number(gasPriceWei)) / 1e18;
    return {
      gasCostUsd: ethCost * ethPriceUsd,
      gasPriceGwei,
      ethPriceUsd,
    };
  }

  private normalizeCacheKey(tokenOrSymbol: string): string {
    const upper = tokenOrSymbol.trim().toUpperCase();
    if (upper === 'ETH' || tokenOrSymbol === ZERO_ADDRESS) return 'WETH';
    return upper;
  }

  private async readChainlinkUsd(feedAddress: Address): Promise<number | undefined> {
    try {
      const [decimals, roundData] = await Promise.all([
        this.client.readContract({
          address: feedAddress,
          abi: AGGREGATOR_V3_ABI,
          functionName: 'decimals',
        }),
        this.client.readContract({
          address: feedAddress,
          abi: AGGREGATOR_V3_ABI,
          functionName: 'latestRoundData',
        }),
      ]);
      const [, answer, , updatedAt] = roundData;
      if (answer <= 0n) return undefined;
      const nowSec = Math.floor(Date.now() / 1000);
      if (Number(updatedAt) === 0 || nowSec - Number(updatedAt) > this.maxStalenessSec) {
        return undefined;
      }
      return Number(formatUnits(answer, decimals));
    } catch {
      return undefined;
    }
  }

  /**
   * Quotes $10.00 USDG -> TOKEN across live v3 fee tiers and v4 pools in a single
   * Multicall3 batch to derive live spot USD price = $10.00 / bestTokenOut
   * (zero hardcoded fallback constants).
   */
  private async readOnChainPoolUsd(
    tokenAddress: Address,
    tokenDecimals: number,
    alsoCheckNativeEthV4: boolean
  ): Promise<LivePriceEntry | undefined> {
    const probeUsdgIn = 10_000_000n; // $10.00 USDG (6 decimals)
    const v3Tiers = [100, 500, 3000, 10000];
    const v4Targets: Array<{ currencyOut: Address; fee: number; ts: number }> = [
      { currencyOut: tokenAddress, fee: 500, ts: 10 },
      { currencyOut: tokenAddress, fee: 3000, ts: 60 },
    ];
    if (alsoCheckNativeEthV4) {
      v4Targets.push({ currencyOut: ZERO_ADDRESS, fee: 500, ts: 10 });
    }

    const contracts: any[] = [
      ...v3Tiers.map((fee) => ({
        address: CONTRACT_ADDRESSES.UNISWAP_V3_QUOTER_V2,
        abi: UNISWAP_V3_QUOTER_V2_ABI,
        functionName: 'quoteExactInputSingle',
        args: [
          {
            tokenIn: USDG_ADDRESS,
            tokenOut: tokenAddress,
            amountIn: probeUsdgIn,
            fee,
            sqrtPriceLimitX96: 0n,
          },
        ],
      })),
      ...v4Targets.map(({ currencyOut, fee, ts }) => {
        const [currency0, currency1] =
          USDG_ADDRESS.toLowerCase() < currencyOut.toLowerCase()
            ? [USDG_ADDRESS, currencyOut]
            : [currencyOut, USDG_ADDRESS];
        const zeroForOne = USDG_ADDRESS.toLowerCase() === currency0.toLowerCase();
        return {
          address: CONTRACT_ADDRESSES.UNISWAP_V4_QUOTER,
          abi: V4_QUOTER_LIVE_ABI,
          functionName: 'quoteExactInputSingle',
          args: [
            {
              poolKey: { currency0, currency1, fee, tickSpacing: ts, hooks: ZERO_ADDRESS },
              zeroForOne,
              exactAmount: probeUsdgIn,
              hookData: '0x',
            },
          ],
        };
      }),
    ];

    const results = await this.client.multicall({
      contracts,
      allowFailure: true,
      multicallAddress: CONTRACT_ADDRESSES.MULTICALL3,
    });

    let bestV3Out = 0n;
    for (let i = 0; i < v3Tiers.length; i++) {
      const r = results[i];
      if (r?.status === 'success' && Array.isArray(r.result)) {
        const out = BigInt(r.result[0] as any);
        if (out > bestV3Out) bestV3Out = out;
      }
    }

    let bestV4Out = 0n;
    for (let i = v3Tiers.length; i < results.length; i++) {
      const r = results[i];
      if (r?.status === 'success' && Array.isArray(r.result)) {
        const out = BigInt(r.result[0] as any);
        if (out > bestV4Out) bestV4Out = out;
      }
    }

    const bestOut = bestV3Out >= bestV4Out ? bestV3Out : bestV4Out;
    if (bestOut === 0n) return undefined;

    const tokensPer10Usd = Number(formatUnits(bestOut, tokenDecimals));
    if (!Number.isFinite(tokensPer10Usd) || tokensPer10Usd <= 0) return undefined;

    return {
      priceUsd: 10.0 / tokensPer10Usd,
      source: bestV3Out >= bestV4Out ? 'uniswap_v3_pool' : 'uniswap_v4_pool',
      fetchedAtMs: Date.now(),
    };
  }
}

export const globalPriceOracle = new LivePriceOracle();
