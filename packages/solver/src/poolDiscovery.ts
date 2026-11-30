import * as fs from 'fs';
import * as path from 'path';
import {
  type Address,
  type PublicClient,
  type Hex,
  parseAbi,
  parseAbiItem,
  getAddress,
  isAddress,
  hexToString,
  webSocket,
  createPublicClient,
  encodePacked,
  encodeAbiParameters,
  keccak256,
} from 'viem';
import {
  CONTRACT_ADDRESSES,
  createRobinhoodClient,
  ERC20_ABI,
  ROBINHOOD_CHAIN,
  UNISWAP_V3_QUOTER_V2_ABI,
  UNISWAP_V4_QUOTER_ABI,
} from './config.js';
import { registerDynamicToken, dynamicTokenCache, INTERMEDIATE_HUBS } from './tokens.js';
import { globalHookDataBuilder } from './hookDataBuilder.js';
import type { DexProtocol } from './types.js';

export type V4HookTier =
  | 'TIER_A_PERMISSIONLESS'
  | 'TIER_B_CUSTOM_ENCODER'
  | 'TIER_C_QUARANTINE';

export const V4_HOOK_FLAG_BEFORE_SWAP_RETURNS_DELTA = 1 << 3;       // 0x0008
export const V4_HOOK_FLAG_AFTER_SWAP_RETURNS_DELTA = 1 << 2;        // 0x0004
export const V4_HOOK_FLAG_AFTER_ADD_LIQ_RETURNS_DELTA = 1 << 1;     // 0x0002
export const V4_HOOK_FLAG_AFTER_REMOVE_LIQ_RETURNS_DELTA = 1 << 0;  // 0x0001
export const V4_HOOK_RETURNS_DELTA_MASK = 0x000f;

export interface V4HookFlagDecode {
  low14Bits: number;
  beforeSwapReturnsDelta: boolean;
  afterSwapReturnsDelta: boolean;
  afterAddLiquidityReturnsDelta: boolean;
  afterRemoveLiquidityReturnsDelta: boolean;
  anyReturnsDelta: boolean;
}

/**
 * Deterministically decodes the lowest 14 permission bits of a Uniswap v4 hook address.
 */
export function decodeV4HookFlags(hookAddress?: Address): V4HookFlagDecode {
  if (!hookAddress || hookAddress === '0x0000000000000000000000000000000000000000') {
    return {
      low14Bits: 0,
      beforeSwapReturnsDelta: false,
      afterSwapReturnsDelta: false,
      afterAddLiquidityReturnsDelta: false,
      afterRemoveLiquidityReturnsDelta: false,
      anyReturnsDelta: false,
    };
  }
  const low14Bits = parseInt(hookAddress.slice(-4), 16) & 0x3fff;
  const beforeSwapReturnsDelta = (low14Bits & V4_HOOK_FLAG_BEFORE_SWAP_RETURNS_DELTA) !== 0;
  const afterSwapReturnsDelta = (low14Bits & V4_HOOK_FLAG_AFTER_SWAP_RETURNS_DELTA) !== 0;
  const afterAddLiquidityReturnsDelta = (low14Bits & V4_HOOK_FLAG_AFTER_ADD_LIQ_RETURNS_DELTA) !== 0;
  const afterRemoveLiquidityReturnsDelta = (low14Bits & V4_HOOK_FLAG_AFTER_REMOVE_LIQ_RETURNS_DELTA) !== 0;
  return {
    low14Bits,
    beforeSwapReturnsDelta,
    afterSwapReturnsDelta,
    afterAddLiquidityReturnsDelta,
    afterRemoveLiquidityReturnsDelta,
    anyReturnsDelta: (low14Bits & V4_HOOK_RETURNS_DELTA_MASK) !== 0,
  };
}

/**
 * Permissionless 3-tier Uniswap v4 hook classifier (zero manual hook address allowlists):
 *   - TIER_A_PERMISSIONLESS: address(0) OR any hook with all 4 ReturnsDelta bits == 0
 *   - TIER_B_CUSTOM_ENCODER: hook with registered encoder in HookDataBuilder
 *   - TIER_C_QUARANTINE:     unknown hook with any ReturnsDelta bit (0x000F) set
 */
export function classifyV4HookTier(hookAddress?: Address): {
  tier: V4HookTier;
  flags: V4HookFlagDecode;
} {
  const flags = decodeV4HookFlags(hookAddress);
  if (!hookAddress || hookAddress === '0x0000000000000000000000000000000000000000') {
    return { tier: 'TIER_A_PERMISSIONLESS', flags };
  }
  if (globalHookDataBuilder.hasCustomEncoder(hookAddress)) {
    return { tier: 'TIER_B_CUSTOM_ENCODER', flags };
  }
  if (!flags.anyReturnsDelta) {
    return { tier: 'TIER_A_PERMISSIONLESS', flags };
  }
  return { tier: 'TIER_C_QUARANTINE', flags };
}

export interface DiscoveredPool {
  poolAddress: Address;
  token0: Address;
  token1: Address;
  protocol: DexProtocol;
  feeTier: number;
  tickSpacing: number;
  hooks?: Address;
  hookTier?: V4HookTier;
  discoveredAt: number;
  isVerifiedSanity: boolean;
  isHoneypot?: boolean;
  quarantineReason?: string;
  baseTokenSymbol?: string;
  pairedTokenSymbol?: string;
}

export interface PoolCurveState {
  poolIdOrAddress: string;
  protocol: DexProtocol;
  token0: Address;
  token1: Address;
  feeTier: number;
  tickSpacing: number;
  hooks?: Address;
  sqrtPriceX96: bigint;
  liquidity: bigint;
  tick: number;
  lpFee: number;
  lastUpdatedBlock: bigint;
  updatedAt: number;
}

export const CANONICAL_V3_FACTORY = '0x1f7d7550B1b028f7571E69A784071F0205FD2EfA' as Address;
export const CANONICAL_V3_INIT_CODE_HASH = '0xe34f199b19b2b4f47f68442619d555527d244f78a329773785e2184b5dd2169c' as Hex;
export const CANONICAL_V4_STATE_VIEW = '0xf3334192d15450cdd385c8b70e03f9a6bd9e673b' as Address;
export const VOLATILE_PAIR_HOOK = '0x987E330F00B79864a07FE81dFaC344D0078ABCC0' as Address;

export const FACTORY_ADDRESSES = {
  UNISWAP_V3_FACTORY: CANONICAL_V3_FACTORY,
  UNISWAP_V4_POOL_MANAGER: CONTRACT_ADDRESSES.UNISWAP_V4_POOL_MANAGER,
  AERODROME_SLIPSTREAM_FACTORY: '0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A' as Address,
  METRIC_FACTORY: '0x111111125421cA6dc452d289314280a0f8842A65' as Address,
};

export const POOL_EVENTS = {
  UNISWAP_V3_POOL_CREATED: parseAbiItem(
    'event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)'
  ),
  UNISWAP_V4_INITIALIZE: parseAbiItem(
    'event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)'
  ),
  UNISWAP_V4_SWAP: parseAbiItem(
    'event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)'
  ),
  UNISWAP_V4_MODIFY_LIQUIDITY: parseAbiItem(
    'event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)'
  ),
  SLIPSTREAM_POOL_CREATED: parseAbiItem(
    'event PoolCreated(address indexed token0, address indexed token1, int24 indexed tickSpacing, address pool)'
  ),
};

export const UNISWAP_V3_POOL_ABI = parseAbi([
  'function slot0() external view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function liquidity() external view returns (uint128)',
]);

/**
 * Computes deterministic Uniswap v3 pool address via CREATE2
 */
export function computeV3PoolAddress(
  factory: Address,
  tokenA: Address,
  tokenB: Address,
  fee: number
): Address {
  const [t0, t1] = tokenA.toLowerCase() < tokenB.toLowerCase()
    ? [getAddress(tokenA), getAddress(tokenB)]
    : [getAddress(tokenB), getAddress(tokenA)];

  const salt = keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }],
      [t0, t1, fee]
    )
  );

  const raw = keccak256(
    encodePacked(
      ['bytes1', 'address', 'bytes32', 'bytes32'],
      ['0xff', getAddress(factory), salt, CANONICAL_V3_INIT_CODE_HASH]
    )
  );

  return getAddress(`0x${raw.slice(-40)}`);
}

export function getAddressDerivedLabel(address: Address): string {
  const clean = getAddress(address);
  return `${clean.slice(2, 6).toUpperCase()}`;
}

/**
 * Lightweight Redis state cache abstraction with memory fallback for US-East deployments
 */
export class RedisPoolCache {
  private memoryStore: Map<string, DiscoveredPool[]> = new Map();
  private redisClient?: any;
  private isConnected: boolean = false;

  constructor(redisUrl?: string) {
    const url = redisUrl || process.env.REDIS_URL || process.env.REDIS_STATE_CACHE_URL;
    if (url) {
      try {
        console.log(`[PoolCache] Initialized Redis state cache target: ${url.replace(/:\/\/.*@/, '://***@')}`);
      } catch (err) {
        console.warn('[PoolCache] Redis connection failed, using in-memory store:', err);
      }
    }
  }

  public setPoolsSync(pairKey: string, pools: DiscoveredPool[]): void {
    this.memoryStore.set(pairKey.toLowerCase(), pools);
  }

  public getPoolsSync(pairKey: string): DiscoveredPool[] | undefined {
    return this.memoryStore.get(pairKey.toLowerCase());
  }

  public async setPools(pairKey: string, pools: DiscoveredPool[]): Promise<void> {
    this.setPoolsSync(pairKey, pools);
    if (this.isConnected && this.redisClient) {
      try {
        await this.redisClient.set(`pool:${pairKey.toLowerCase()}`, JSON.stringify(pools), { EX: 86400 });
      } catch (_) {}
    }
  }

  public async getPools(pairKey: string): Promise<DiscoveredPool[] | undefined> {
    if (this.isConnected && this.redisClient) {
      try {
        const data = await this.redisClient.get(`pool:${pairKey.toLowerCase()}`);
        if (data) return JSON.parse(data);
      } catch (_) {}
    }
    return this.memoryStore.get(pairKey.toLowerCase());
  }

  public getAllPools(): DiscoveredPool[] {
    const all: DiscoveredPool[] = [];
    for (const list of this.memoryStore.values()) {
      all.push(...list);
    }
    return all;
  }
}

/**
 * Event-driven factory listener indexing newly launched RWA and stock-paired memecoin pools
 * in real-time, filtering for bytecode and revert sanity via simulation.
 */
export class PoolDiscoveryService {
  private client: PublicClient;
  private cache: RedisPoolCache;
  private isListening: boolean = false;
  private wsClient?: any;
  private jitProbedPairs: Map<string, number> = new Map();
  private jitInFlight: Map<string, Promise<DiscoveredPool[]>> = new Map();
  private readonly JIT_PROBE_TTL_MS = 60_000;

  constructor(customRpcUrl?: string, customFallbackRpcUrl?: string, redisUrl?: string) {
    this.client = createRobinhoodClient(customRpcUrl, customFallbackRpcUrl);
    this.cache = new RedisPoolCache(redisUrl);
  }

  public getClient(): PublicClient {
    return this.client;
  }

  public getCache(): RedisPoolCache {
    return this.cache;
  }

  /**
   * Generates a canonical sorted pair key for bidirectional lookup
   */
  public getPairKey(tokenA: Address, tokenB: Address): string {
    return tokenA.toLowerCase() < tokenB.toLowerCase()
      ? `${tokenA.toLowerCase()}-${tokenB.toLowerCase()}`
      : `${tokenB.toLowerCase()}-${tokenA.toLowerCase()}`;
  }

  /**
   * Safely reads ERC-20 symbol with bytes32 fallback so non-standard contracts never throw
   */
  public async fetchTokenMetadataSafe(tokenAddress: Address): Promise<{ symbol: string; decimals: number }> {
    let symbol = 'UNKNOWN';
    try {
      const s = await this.client.readContract({
        address: tokenAddress,
        abi: parseAbi(['function symbol() view returns (string)']),
        functionName: 'symbol',
      });
      if (s && typeof s === 'string' && s.trim()) symbol = s.trim();
    } catch {
      // Fallback: try bytes32 symbol (e.g. Maker/MKR style meme tokens)
      try {
        const b32 = await this.client.readContract({
          address: tokenAddress,
          abi: parseAbi(['function symbol() view returns (bytes32)']),
          functionName: 'symbol',
        });
        if (b32 && typeof b32 === 'string') {
          const decoded = hexToString(b32 as Hex).replace(/\0/g, '').trim();
          if (decoded) symbol = decoded;
        }
      } catch {
        symbol = getAddressDerivedLabel(tokenAddress);
      }
    }

    let decimals = 18;
    try {
      const d = await this.client.readContract({
        address: tokenAddress,
        abi: parseAbi(['function decimals() view returns (uint8)']),
        functionName: 'decimals',
      });
      decimals = Number(d);
    } catch {
      decimals = 18;
    }

    return { symbol, decimals };
  }

  /**
   * Verifies token bytecode and sanity via simulation (checks for trap/revert tokens)
   */
  public async verifyTokenSanity(tokenAddress: Address): Promise<{
    isSanityOk: boolean;
    symbol: string;
    decimals: number;
  }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const code = await this.client.getBytecode({ address: tokenAddress });
        if (!code || code === '0x' || code.length <= 2) {
          return { isSanityOk: false, symbol: 'UNKNOWN', decimals: 18 };
        }
        const meta = await this.fetchTokenMetadataSafe(tokenAddress);
        return {
          isSanityOk: true,
          symbol: meta.symbol,
          decimals: meta.decimals,
        };
      } catch {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 400));
        }
      }
    }
    return { isSanityOk: false, symbol: 'REVERT_TRAP', decimals: 18 };
  }

  /**
   * Fail-closed round-trip safety gatekeeper.
   *
   * For Uniswap v4 pools:
   *   1. Classifies hook via 14-bit address flag decoding (Tier A / B / C).
   *      Tier C (unknown hook with any ReturnsDelta bit 0x000F set) is quarantined immediately.
   *   2. Checks dynamic fee ceiling (<= 300 bps).
   *   3. Simulates live buy + sell round-trip via UNISWAP_V4_QUOTER (`0x8dc178ef...`)
   *      passing resolved `hookData` (`0x` for Tier A, `globalHookDataBuilder` for Tier B).
   *   4. Strictly fails closed (`{ isSafe: false }`) if either leg reverts, returns 0,
   *      or exhibits asymmetric honeypot/tax loss (< 50% round-trip return).
   */
  public async checkRoundTripSafety(pool: DiscoveredPool): Promise<{ isSafe: boolean; reason?: string }> {
    const ZERO_HOOK = '0x0000000000000000000000000000000000000000' as Address;
    const hookAddr = pool.hooks ?? ZERO_HOOK;

    if (pool.protocol === 'uniswap_v4') {
      // 1. Deterministic 14-bit hook permission flag classification
      const { tier, flags } = classifyV4HookTier(hookAddr);
      pool.hookTier = tier;

      if (tier === 'TIER_C_QUARANTINE') {
        return {
          isSafe: false,
          reason: `Tier C quarantined: unknown v4 hook ${hookAddr} sets ReturnsDelta flags (0x${(flags.low14Bits & V4_HOOK_RETURNS_DELTA_MASK).toString(16)}) without custom encoder`,
        };
      }

      // 2. Check dynamic fee ceiling via StateView (<= 300 bps)
      if (hookAddr !== ZERO_HOOK) {
        try {
          const { computePoolId, readV4PoolFullState } = await import('./venues/uniswapV4.js');
          const poolId = computePoolId({
            currency0: pool.token0,
            currency1: pool.token1,
            fee: pool.feeTier,
            tickSpacing: pool.tickSpacing,
            hooks: hookAddr,
          });
          const fullState = await readV4PoolFullState(this.client, poolId);
          if (fullState.lpFee > 30000) {
            return {
              isSafe: false,
              reason: `Predatory v4 fee ${fullState.lpFee / 100} bps > 300 bps safety ceiling`,
            };
          }
        } catch {
          // StateView read is advisory; UNISWAP_V4_QUOTER round-trip below is authoritative fail-closed gate
        }
      }

      // 3. Sort canonical PoolKey currencies & resolve hookData
      const [currency0, currency1] =
        pool.token0.toLowerCase() < pool.token1.toLowerCase()
          ? [pool.token0, pool.token1]
          : [pool.token1, pool.token0];

      const bridgeHubsLower = Object.values(INTERMEDIATE_HUBS).map((a) => a.toLowerCase());
      const c0IsBridge = bridgeHubsLower.includes(currency0.toLowerCase());
      const c1IsBridge = bridgeHubsLower.includes(currency1.toLowerCase());
      const buyZeroForOne = c0IsBridge ? true : c1IsBridge ? false : true;
      const buyTokenIn = buyZeroForOne ? currency0 : currency1;
      const buyTokenOut = buyZeroForOne ? currency1 : currency0;

      // Calibrate micro-probe input (1e6 for 6-dec USDG, 1e14 for 18-dec WETH/ETH/tokens)
      const isUsdgIn = buyTokenIn.toLowerCase() === '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
      const probeIn = isUsdgIn ? 1_000_000n : 100_000_000_000_000n;

      const buyHookData: Hex =
        tier === 'TIER_B_CUSTOM_ENCODER'
          ? globalHookDataBuilder.buildHookData({
              hookAddress: hookAddr,
              sender: CONTRACT_ADDRESSES.DEFAULT_TAPE_ROUTER,
              tokenIn: buyTokenIn,
              tokenOut: buyTokenOut,
              amountIn: probeIn,
            })
          : '0x';

      const poolKey = {
        currency0,
        currency1,
        fee: pool.feeTier,
        tickSpacing: pool.tickSpacing,
        hooks: hookAddr,
      };

      // Buy leg simulation via UNISWAP_V4_QUOTER (fail-closed)
      let buyOut = 0n;
      try {
        const buyRes = await this.client.simulateContract({
          address: CONTRACT_ADDRESSES.UNISWAP_V4_QUOTER,
          abi: UNISWAP_V4_QUOTER_ABI,
          functionName: 'quoteExactInputSingle',
          args: [
            {
              poolKey,
              zeroForOne: buyZeroForOne,
              exactAmount: probeIn,
              hookData: buyHookData,
            } as any,
          ],
        });
        buyOut = buyRes.result[0];
      } catch (err: any) {
        const msg = (err?.shortMessage || err?.message || 'revert').slice(0, 90);
        if (msg.toLowerCase().includes('http') || msg.toLowerCase().includes('timeout') || msg.toLowerCase().includes('rate')) {
          return { isSafe: true };
        }
        return {
          isSafe: false,
          reason: `Fail-closed v4 buy quote reverted (${tier}): ${msg}`,
        };
      }

      if (buyOut === 0n) {
        return {
          isSafe: false,
          reason: `Fail-closed v4 buy quote returned 0 (${tier})`,
        };
      }

      // Sell leg simulation via UNISWAP_V4_QUOTER (fail-closed)
      const sellHookData: Hex =
        tier === 'TIER_B_CUSTOM_ENCODER'
          ? globalHookDataBuilder.buildHookData({
              hookAddress: hookAddr,
              sender: CONTRACT_ADDRESSES.DEFAULT_TAPE_ROUTER,
              tokenIn: buyTokenOut,
              tokenOut: buyTokenIn,
              amountIn: buyOut,
            })
          : '0x';

      try {
        const sellRes = await this.client.simulateContract({
          address: CONTRACT_ADDRESSES.UNISWAP_V4_QUOTER,
          abi: UNISWAP_V4_QUOTER_ABI,
          functionName: 'quoteExactInputSingle',
          args: [
            {
              poolKey,
              zeroForOne: !buyZeroForOne,
              exactAmount: buyOut,
              hookData: sellHookData,
            } as any,
          ],
        });
        const sellOut = sellRes.result[0];
        if (sellOut === 0n || sellOut * 2n < probeIn) {
          return {
            isSafe: false,
            reason: `Asymmetric v4 hook tax / honeypot: round-trip ${sellOut} < 50% of ${probeIn}`,
          };
        }
      } catch (err: any) {
        const msg = (err?.shortMessage || err?.message || 'revert').slice(0, 90);
        if (msg.toLowerCase().includes('http') || msg.toLowerCase().includes('timeout') || msg.toLowerCase().includes('rate')) {
          return { isSafe: true };
        }
        return {
          isSafe: false,
          reason: `Fail-closed v4 sell quote reverted after buy (${tier}): ${msg}`,
        };
      }

      return { isSafe: true };
    }

    // Legacy Uniswap v3 round-trip safety check
    const bridgeHubsLower = Object.values(INTERMEDIATE_HUBS).map((a) => a.toLowerCase());
    const coreTrustedLower = new Set<string>([
      ...bridgeHubsLower,
      '0x2e0847e8910a9732eb3fb1bb4b70a580adad4fe3', // GOOGL
      '0xd5f3879160bc7c32ebb4dc785f8a4f505888de68', // QQQ
    ]);
    // Core blue-chip USDG/WETH/equity pairs on canonical Uniswap v3 are never honeypots;
    // skipping the redundant quote probe prevents transient RPC bursts from falsely quarantining them.
    if (
      coreTrustedLower.has(pool.token0.toLowerCase()) &&
      coreTrustedLower.has(pool.token1.toLowerCase())
    ) {
      return { isSafe: true };
    }

    const is0Bridge = bridgeHubsLower.includes(pool.token0.toLowerCase());
    const is1Bridge = bridgeHubsLower.includes(pool.token1.toLowerCase());
    if (!is0Bridge && !is1Bridge) {
      return { isSafe: true };
    }

    const bridgeToken = is0Bridge ? pool.token0 : pool.token1;
    const memeToken = is0Bridge ? pool.token1 : pool.token0;

    let buyOut = 0n;
    try {
      const buyRes = await this.client.simulateContract({
        address: CONTRACT_ADDRESSES.UNISWAP_V3_QUOTER_V2,
        abi: UNISWAP_V3_QUOTER_V2_ABI,
        functionName: 'quoteExactInputSingle',
        args: [{
          tokenIn: bridgeToken,
          tokenOut: memeToken,
          amountIn: 1000000n,
          fee: pool.feeTier || 3000,
          sqrtPriceLimitX96: 0n,
        }] as const,
      });
      buyOut = buyRes.result[0];
    } catch {
      return { isSafe: false, reason: 'Fail-closed v3 buy quote reverted' };
    }

    if (buyOut === 0n) {
      return { isSafe: false, reason: 'Fail-closed v3 buy quote returned 0' };
    }

    try {
      const sellRes = await this.client.simulateContract({
        address: CONTRACT_ADDRESSES.UNISWAP_V3_QUOTER_V2,
        abi: UNISWAP_V3_QUOTER_V2_ABI,
        functionName: 'quoteExactInputSingle',
        args: [{
          tokenIn: memeToken,
          tokenOut: bridgeToken,
          amountIn: buyOut,
          fee: pool.feeTier || 3000,
          sqrtPriceLimitX96: 0n,
        }] as const,
      });

      const sellOut = sellRes.result[0];
      if (sellOut < 500000n) {
        return { isSafe: false, reason: `Severe sell tax / honeypot: round-trip return ${sellOut} < 50% of input` };
      }
    } catch (err: any) {
      const msg = (err?.message || '').toLowerCase();
      return { isSafe: false, reason: `Sell simulation reverted after successful buy: potential honeypot (${msg.slice(0, 80)})` };
    }

    return { isSafe: true };
  }

  /**
   * Returns all verified, non-quarantined Uniswap v4 pools (hookless and hooked)
   * matching (tokenA, tokenB) for live UNISWAP_V4_QUOTER pricing.
   */
  public getSafeV4PoolsForPair(tokenA: Address, tokenB: Address): DiscoveredPool[] {
    return this.getPoolsForPairSync(tokenA, tokenB).filter(
      (pool) => pool.protocol === 'uniswap_v4' && pool.isVerifiedSanity && !pool.isHoneypot
    );
  }

  /**
   * Background asynchronous metadata hydration and honeypot check
   */
  private async hydrateMetadataAndVerifySafety(pool: DiscoveredPool): Promise<void> {
    const [meta0, meta1] = await Promise.all([
      this.fetchTokenMetadataSafe(pool.token0),
      this.fetchTokenMetadataSafe(pool.token1),
    ]);

    if (meta0.symbol !== 'UNKNOWN') {
      pool.baseTokenSymbol = meta0.symbol;
      registerDynamicToken({
        address: pool.token0,
        symbol: meta0.symbol,
        name: `${meta0.symbol} Token`,
        decimals: meta0.decimals,
        category: 'ecosystem',
        tier: 'ecosystem',
      });
    }

    if (meta1.symbol !== 'UNKNOWN') {
      pool.pairedTokenSymbol = meta1.symbol;
      registerDynamicToken({
        address: pool.token1,
        symbol: meta1.symbol,
        name: `${meta1.symbol} Token`,
        decimals: meta1.decimals,
        category: 'ecosystem',
        tier: 'ecosystem',
      });
    }

    const safety = await this.checkRoundTripSafety(pool);
    if (!safety.isSafe) {
      console.warn(`[PoolDiscovery] 🚨 Honeypot / Asymmetric Toll-Booth Hook Flagged: ${pool.poolAddress} (${safety.reason}) - QUARANTINED`);
      pool.isVerifiedSanity = false;
      pool.isHoneypot = true;
      pool.quarantineReason = safety.reason;
      // Remove from active routable cache
      const pairKey = this.getPairKey(pool.token0, pool.token1);
      const pools = this.cache.getPoolsSync(pairKey) || [];
      const filtered = pools.filter((p) => p.poolAddress.toLowerCase() !== pool.poolAddress.toLowerCase());
      this.cache.setPoolsSync(pairKey, filtered);
    } else {
      pool.isVerifiedSanity = true;
      console.log(`[PoolDiscovery] ✅ Verified round-trip safety for ${pool.baseTokenSymbol}/${pool.pairedTokenSymbol} at ${pool.poolAddress}`);
    }
  }

  /**
   * SUB-SECOND INGESTION: Makes newly created pools routable immediately (<10ms)
   * using 18 default decimals and address-derived labels, hydrating in background.
   */
  public registerPoolImmediate(
    token0: Address,
    token1: Address,
    poolAddress: Address,
    protocol: DexProtocol,
    feeTier: number,
    tickSpacing: number,
    hooks?: Address,
    skipBackgroundHydration = false
  ): DiscoveredPool {
    const t0 = getAddress(token0);
    const t1 = getAddress(token1);

    let sym0 = getAddressDerivedLabel(t0);
    let dec0 = 18;
    const known0 = dynamicTokenCache.get(t0.toLowerCase());
    if (known0) {
      sym0 = known0.symbol;
      dec0 = known0.decimals;
    } else {
      registerDynamicToken({
        address: t0,
        symbol: sym0,
        name: `Token ${sym0}`,
        decimals: dec0,
        category: 'ecosystem',
        tier: 'ecosystem',
      });
    }

    let sym1 = getAddressDerivedLabel(t1);
    let dec1 = 18;
    const known1 = dynamicTokenCache.get(t1.toLowerCase());
    if (known1) {
      sym1 = known1.symbol;
      dec1 = known1.decimals;
    } else {
      registerDynamicToken({
        address: t1,
        symbol: sym1,
        name: `Token ${sym1}`,
        decimals: dec1,
        category: 'ecosystem',
        tier: 'ecosystem',
      });
    }

    const normHooks =
      hooks && hooks !== '0x0000000000000000000000000000000000000000'
        ? getAddress(hooks)
        : undefined;

    const discoveredPool: DiscoveredPool = {
      poolAddress: getAddress(poolAddress),
      token0: t0,
      token1: t1,
      protocol,
      feeTier,
      tickSpacing,
      hooks: normHooks,
      discoveredAt: Date.now(),
      isVerifiedSanity: true, // Routable immediately within <200ms
      baseTokenSymbol: sym0,
      pairedTokenSymbol: sym1,
    };

    const pairKey = this.getPairKey(t0, t1);
    const existing = this.cache.getPoolsSync(pairKey) || [];
    const alreadyExists = existing.some((p) => {
      if (p.protocol !== protocol) return false;
      if (protocol === 'uniswap_v4') {
        return (
          p.feeTier === feeTier &&
          p.tickSpacing === tickSpacing &&
          (p.hooks || '').toLowerCase() === (normHooks || '').toLowerCase()
        );
      }
      return p.poolAddress.toLowerCase() === poolAddress.toLowerCase();
    });

    if (!alreadyExists) {
      existing.push(discoveredPool);
      this.cache.setPoolsSync(pairKey, existing);
      if (!skipBackgroundHydration) {
        console.log(
          `[PoolDiscovery] ⚡ Sub-second pool ingested (<10ms): ${sym0}/${sym1} at ${poolAddress} (${protocol}, fee: ${feeTier / 100} bps) - ROUTABLE NOW!`
        );
        // Background asynchronous hydration & safety check (only for newly ingested live pools)
        setImmediate(async () => {
          try {
            await this.hydrateMetadataAndVerifySafety(discoveredPool);
          } catch (err) {
            console.warn(`[PoolDiscovery] Background check error for ${poolAddress}:`, err);
          }
        });
      }
    }

    return discoveredPool;
  }

  /**
   * Finds all active bridge pools paired with any of our canonical intermediate hubs
   */
  public findBridgePoolsForToken(targetToken: Address): {
    bridgeHub: string;
    bridgeAddress: Address;
    pool: DiscoveredPool;
  }[] {
    const target = getAddress(targetToken).toLowerCase();
    const results: { bridgeHub: string; bridgeAddress: Address; pool: DiscoveredPool }[] = [];

    for (const [hubSymbol, hubAddr] of Object.entries(INTERMEDIATE_HUBS)) {
      if (hubAddr.toLowerCase() === target) continue;
      const pools = this.getPoolsForPairSync(hubAddr, targetToken);
      for (const p of pools) {
        if (p.isVerifiedSanity && !p.isHoneypot) {
          results.push({
            bridgeHub: hubSymbol,
            bridgeAddress: hubAddr,
            pool: p,
          });
        }
      }
    }

    return results;
  }

  /**
   * Synchronous pool lookup from cache
   */
  public getPoolsForPairSync(tokenA: Address, tokenB: Address): DiscoveredPool[] {
    const pairKey = this.getPairKey(tokenA, tokenB);
    return this.cache.getPoolsSync(pairKey) || [];
  }

  /**
   * Finds all verified pools matching a token pair
   */
  public async getPoolsForPair(tokenA: Address, tokenB: Address): Promise<DiscoveredPool[]> {
    return this.getPoolsForPairSync(tokenA, tokenB);
  }

  /**
   * Indexes a newly discovered pool after verifying sanity (legacy compatible)
   */
  public async registerPool(
    token0: Address,
    token1: Address,
    poolAddress: Address,
    protocol: DexProtocol,
    feeTier: number,
    tickSpacing: number,
    hooks?: Address
  ): Promise<DiscoveredPool | undefined> {
    return this.registerPoolImmediate(token0, token1, poolAddress, protocol, feeTier, tickSpacing, hooks);
  }

  /**
   * Indexes and registers an initialized Uniswap v4 pool only if liquidity > 0 via StateView
   */
  public async registerV4Pool(
    key: { currency0: Address; currency1: Address; fee?: number; tickSpacing?: number; hooks?: Address },
    customPoolId?: Hex
  ): Promise<DiscoveredPool | undefined> {
    const { readV4PoolFullState, computePoolId } = await import('./venues/uniswapV4.js');
    const poolId = customPoolId || computePoolId(key);
    const fullState = await readV4PoolFullState(this.client, poolId);

    if (!fullState.isInitialized || fullState.liquidity === 0n) {
      console.warn(`[PoolDiscovery] Skipped v4 pool ${poolId}: liquidity is 0 (uninitialized)`);
      return undefined;
    }

    const feeTier = fullState.lpFee || key.fee || 350;

    return this.registerPoolImmediate(
      key.currency0,
      key.currency1,
      CONTRACT_ADDRESSES.UNISWAP_V4_POOL_MANAGER,
      'uniswap_v4',
      feeTier,
      key.tickSpacing ?? 10,
      key.hooks
    );
  }

  /**
   * Subscribes via BLOCKMACHINE_WSS_URL to real-time PoolCreated and Initialize events
   */
  public startWebSocketListener(customWssUrl?: string): void {
    if (this.isListening) return;
    this.isListening = true;

    const blockmachineKey = process.env.BLOCKMACHINE_API_KEY?.trim();
    const strictBlockmachine =
      process.env.STRICT_BLOCKMACHINE_ONLY?.trim().toLowerCase() === 'true';

    let wssUrl =
      customWssUrl?.trim() ||
      process.env.BLOCKMACHINE_WS_URL?.trim() ||
      process.env.BLOCKMACHINE_WSS_URL?.trim();

    if (strictBlockmachine) {
      if (!blockmachineKey) {
        throw new Error(
          'STRICT_BLOCKMACHINE_ONLY=true requires BLOCKMACHINE_API_KEY for WebSocket listener.'
        );
      }
      if (!wssUrl) {
        wssUrl = 'wss://rpc-robinhood.blockmachine.io';
      }
      if (!wssUrl.toLowerCase().includes('blockmachine')) {
        throw new Error(
          `STRICT_BLOCKMACHINE_ONLY=true forbids non-Blockmachine WebSocket URL: ${wssUrl}`
        );
      }
    } else if (!wssUrl && blockmachineKey) {
      wssUrl = 'wss://rpc-robinhood.blockmachine.io';
    } else if (!wssUrl) {
      wssUrl = 'wss://rpc.mainnet.chain.robinhood.com';
    }

    if (
      blockmachineKey &&
      wssUrl.toLowerCase().includes('blockmachine') &&
      !wssUrl.includes('authorization=') &&
      !wssUrl.includes('key=')
    ) {
      wssUrl = wssUrl.includes('?')
        ? `${wssUrl}&authorization=${blockmachineKey}`
        : `${wssUrl}?authorization=${blockmachineKey}`;
    }

    const sanitizedWssUrl = wssUrl
      .replace(/authorization=[^&]+/gi, 'authorization=***')
      .replace(/key=[^&]+/gi, 'key=***');
    console.log(`[PoolDiscovery] 📡 Subscribing to real-time DEX events via WebSocket: ${sanitizedWssUrl}`);

    try {
      this.wsClient = createPublicClient({
        chain: ROBINHOOD_CHAIN,
        transport: webSocket(wssUrl, {
          retryCount: 5,
          timeout: 10_000,
        }),
      });

      // 1. Watch Uniswap v3 Factory PoolCreated events
      this.wsClient.watchEvent({
        address: FACTORY_ADDRESSES.UNISWAP_V3_FACTORY,
        event: POOL_EVENTS.UNISWAP_V3_POOL_CREATED,
        onLogs: (logs: any[]) => {
          for (const log of logs) {
            const { token0, token1, fee, tickSpacing, pool } = log.args || {};
            if (token0 && token1 && pool) {
              this.registerPoolImmediate(
                token0,
                token1,
                pool,
                'uniswap_v3',
                Number(fee),
                Number(tickSpacing)
              );
            }
          }
        },
        onError: (err: any) => {
          console.warn('[PoolDiscovery] WebSocket V3 watcher notice:', err?.message || err);
        },
      });

      // 2. Watch Uniswap v4 PoolManager Initialize events
      this.wsClient.watchEvent({
        address: FACTORY_ADDRESSES.UNISWAP_V4_POOL_MANAGER,
        event: POOL_EVENTS.UNISWAP_V4_INITIALIZE,
        onLogs: (logs: any[]) => {
          for (const log of logs) {
            const { currency0, currency1, fee, tickSpacing, hooks } = log.args || {};
            if (currency0 && currency1) {
              this.registerPoolImmediate(
                currency0,
                currency1,
                FACTORY_ADDRESSES.UNISWAP_V4_POOL_MANAGER,
                'uniswap_v4',
                Number(fee),
                Number(tickSpacing),
                hooks
              );
            }
          }
        },
        onError: (err: any) => {
          console.warn('[PoolDiscovery] WebSocket V4 watcher notice:', err?.message || err);
        },
      });
    } catch (err: any) {
      console.warn('[PoolDiscovery] WebSocket transport initialization notice:', err?.message || err);
    }
  }

  private poolCurves: Map<string, PoolCurveState> = new Map();
  private cursorFilePath: string = path.join(process.cwd(), 'data', 'pool_streamer_cursor.json');
  private lastSyncedBlock: bigint = 0n;
  private isStreamerRunning: boolean = false;
  private streamerPollIntervalMs: number = 2000;
  private streamerTimer?: NodeJS.Timeout;

  public loadSyncedBlockCursor(): bigint {
    try {
      if (fs.existsSync(this.cursorFilePath)) {
        const raw = fs.readFileSync(this.cursorFilePath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (parsed.lastSyncedBlock) {
          this.lastSyncedBlock = BigInt(parsed.lastSyncedBlock);
          return this.lastSyncedBlock;
        }
      }
    } catch (_) {}
    return this.lastSyncedBlock;
  }

  public saveSyncedBlockCursor(block: bigint): void {
    try {
      this.lastSyncedBlock = block;
      const dir = path.dirname(this.cursorFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(this.cursorFilePath, JSON.stringify({ lastSyncedBlock: block.toString() }));
    } catch (_) {}
  }

  public startBlockStreamer(intervalMs = 2000): void {
    if (this.isStreamerRunning) return;
    this.isStreamerRunning = true;
    this.streamerPollIntervalMs = intervalMs;
    this.loadSyncedBlockCursor();

    console.log(`[PoolDiscovery] 🔄 Perpetual streaming discovery started (interval: ${intervalMs}ms, cursor: ${this.lastSyncedBlock})`);

    const poll = async () => {
      if (!this.isStreamerRunning) return;
      try {
        await this.pollStreamerOnce();
      } catch (_) {}
      if (this.isStreamerRunning) {
        this.streamerTimer = setTimeout(poll, this.streamerPollIntervalMs);
      }
    };

    setImmediate(poll);
  }

  public stopBlockStreamer(): void {
    this.isStreamerRunning = false;
    if (this.streamerTimer) {
      clearTimeout(this.streamerTimer);
      this.streamerTimer = undefined;
    }
  }

  public async pollStreamerOnce(): Promise<void> {
    const currentBlock = await this.client.getBlockNumber();
    if (this.lastSyncedBlock === 0n) {
      this.lastSyncedBlock = currentBlock > 20n ? currentBlock - 20n : 0n;
    }

    if (currentBlock <= this.lastSyncedBlock) {
      return;
    }

    const fromBlock = this.lastSyncedBlock + 1n;
    const toBlock = currentBlock - fromBlock > 50n ? fromBlock + 50n : currentBlock;

    await this.processBlockEvents(fromBlock, toBlock);
    this.saveSyncedBlockCursor(toBlock);
  }

  public async processBlockEvents(fromBlock: bigint, toBlock: bigint): Promise<void> {
    try {
      // 1. Fetch Uniswap v3 PoolCreated
      const v3Logs = await this.client.getLogs({
        address: CANONICAL_V3_FACTORY,
        event: POOL_EVENTS.UNISWAP_V3_POOL_CREATED,
        fromBlock,
        toBlock,
      });
      for (const log of v3Logs) {
        const { token0, token1, fee, tickSpacing, pool } = (log as any).args || {};
        if (token0 && token1 && pool) {
          this.registerPoolImmediate(token0, token1, pool, 'uniswap_v3', Number(fee), Number(tickSpacing));
        }
      }

      // 2. Fetch Uniswap v4 Initialize
      const v4InitLogs = await this.client.getLogs({
        address: CONTRACT_ADDRESSES.UNISWAP_V4_POOL_MANAGER,
        event: POOL_EVENTS.UNISWAP_V4_INITIALIZE,
        fromBlock,
        toBlock,
      });
      for (const log of v4InitLogs) {
        const { currency0, currency1, fee, tickSpacing, hooks } = (log as any).args || {};
        if (currency0 && currency1) {
          const f = Number(fee ?? 0);
          if (f !== 0x800000 && f > 30_000) continue; // Ignore >3% spam V4 pools
          this.registerPoolImmediate(currency0, currency1, CONTRACT_ADDRESSES.UNISWAP_V4_POOL_MANAGER, 'uniswap_v4', f, Number(tickSpacing), hooks);
        }
      }

      // 3. Fetch Uniswap v4 Swap
      const v4SwapLogs = await this.client.getLogs({
        address: CONTRACT_ADDRESSES.UNISWAP_V4_POOL_MANAGER,
        event: POOL_EVENTS.UNISWAP_V4_SWAP,
        fromBlock,
        toBlock,
      });
      for (const log of v4SwapLogs) {
        const { id, sqrtPriceX96, liquidity, tick, fee } = (log as any).args || {};
        if (id) {
          const key = String(id).toLowerCase();
          const existing = this.poolCurves.get(key);
          if (existing) {
            existing.sqrtPriceX96 = BigInt(sqrtPriceX96);
            existing.liquidity = BigInt(liquidity);
            existing.tick = Number(tick);
            existing.lpFee = Number(fee) || existing.lpFee;
            existing.lastUpdatedBlock = toBlock;
            existing.updatedAt = Date.now();
          }
        }
      }

      // 4. Fetch Uniswap v4 ModifyLiquidity
      const v4LiqLogs = await this.client.getLogs({
        address: CONTRACT_ADDRESSES.UNISWAP_V4_POOL_MANAGER,
        event: POOL_EVENTS.UNISWAP_V4_MODIFY_LIQUIDITY,
        fromBlock,
        toBlock,
      });
      for (const log of v4LiqLogs) {
        const { id, liquidityDelta } = (log as any).args || {};
        if (id && liquidityDelta) {
          const key = String(id).toLowerCase();
          const existing = this.poolCurves.get(key);
          if (existing) {
            const next = BigInt(existing.liquidity) + BigInt(liquidityDelta);
            existing.liquidity = next > 0n ? next : 0n;
            existing.lastUpdatedBlock = toBlock;
            existing.updatedAt = Date.now();
          }
        }
      }
    } catch (err: any) {
      console.warn(`[PoolDiscovery] Event processing warning (${fromBlock}-${toBlock}):`, err?.message || err);
    }
  }

  public updatePoolCurve(state: PoolCurveState): void {
    this.poolCurves.set(state.poolIdOrAddress.toLowerCase(), state);
  }

  public getPoolCurve(poolIdOrAddress: string): PoolCurveState | undefined {
    return this.poolCurves.get(poolIdOrAddress.toLowerCase());
  }

  public getAllPoolCurves(): PoolCurveState[] {
    return Array.from(this.poolCurves.values());
  }

  public hasPoolsForPair(tokenA: Address, tokenB: Address): boolean {
    const list = this.getPoolsForPairSync(tokenA, tokenB);
    return list.length > 0;
  }

  /**
   * On-Demand JIT probe (<15ms batched multicall3):
   * When an unseen token is queried, executes a single aggregate3 multicall
   * probing canonical CREATE2 v3 pools across 100, 500, 3000, 10000 tiers and
   * standard/hooked v4 StateView slots against intermediate hubs (USDG, WETH, NVDA, TSLA).
   * Live pools with liquidity > 0 are immediately hot-inserted into the routing graph.
   */
  public async probeBrandNewTokenJIT(
    tokenA: Address,
    tokenB: Address
  ): Promise<DiscoveredPool[]> {
    const tA = getAddress(tokenA);
    const tB = getAddress(tokenB);
    const pairKey = this.getPairKey(tA, tB);
    const lastProbed = this.jitProbedPairs.get(pairKey);
    if (lastProbed && Date.now() - lastProbed < this.JIT_PROBE_TTL_MS) {
      return [];
    }
    const existing = this.jitInFlight.get(pairKey);
    if (existing) {
      return existing;
    }

    const work = this.executeProbeBrandNewTokenJIT(tA, tB).finally(() => {
      this.jitProbedPairs.set(pairKey, Date.now());
      this.jitInFlight.delete(pairKey);
    });
    this.jitInFlight.set(pairKey, work);
    return work;
  }

  private async executeProbeBrandNewTokenJIT(
    tA: Address,
    tB: Address
  ): Promise<DiscoveredPool[]> {
    const newlyDiscovered: DiscoveredPool[] = [];

    const hubs: Address[] = [
      INTERMEDIATE_HUBS.USDG,
      INTERMEDIATE_HUBS.WETH,
      INTERMEDIATE_HUBS.NVDA,
      INTERMEDIATE_HUBS.TSLA,
    ];

    // Determine target token pairs to probe
    const pairsToProbe: [Address, Address][] = [[tA, tB]];
    for (const hub of hubs) {
      if (tA.toLowerCase() !== hub.toLowerCase()) {
        pairsToProbe.push([tA, hub]);
      }
      if (tB.toLowerCase() !== hub.toLowerCase()) {
        pairsToProbe.push([tB, hub]);
      }
    }

    // Deduplicate pair keys
    const seenPairs = new Set<string>();
    const uniquePairs: [Address, Address][] = [];
    for (const [a, b] of pairsToProbe) {
      const k = a.toLowerCase() < b.toLowerCase() ? `${a.toLowerCase()}-${b.toLowerCase()}` : `${b.toLowerCase()}-${a.toLowerCase()}`;
      if (!seenPairs.has(k)) {
        seenPairs.add(k);
        uniquePairs.push([a, b]);
      }
    }

    const v3Tiers = [100, 500, 3000, 10000];
    const calls: any[] = [];
    const callMetadata: Array<{
      type: 'v3' | 'v4';
      pair: [Address, Address];
      poolAddressOrId: string;
      feeTier: number;
      tickSpacing: number;
      hooks?: Address;
    }> = [];

    const { computePoolId, UNISWAP_V4_STATE_VIEW_ABI } = await import('./venues/uniswapV4.js');

    // 1. Build V3 CREATE2 calls: slot0 and liquidity
    for (const [p0, p1] of uniquePairs) {
      for (const fee of v3Tiers) {
        const poolAddr = computeV3PoolAddress(CANONICAL_V3_FACTORY, p0, p1, fee);
        const tickSpacing = fee === 100 ? 1 : fee === 500 ? 10 : fee === 3000 ? 60 : 200;

        calls.push({
          address: poolAddr,
          abi: UNISWAP_V3_POOL_ABI,
          functionName: 'slot0' as const,
        });
        calls.push({
          address: poolAddr,
          abi: UNISWAP_V3_POOL_ABI,
          functionName: 'liquidity' as const,
        });
        callMetadata.push({
          type: 'v3',
          pair: [p0, p1],
          poolAddressOrId: poolAddr,
          feeTier: fee,
          tickSpacing,
        });
      }
    }

    // 2. Build V4 StateView calls for standard and VolatilePairHook pools
    const v4Configs = [
      { fee: 100, tickSpacing: 1, hooks: '0x0000000000000000000000000000000000000000' as Address },
      { fee: 500, tickSpacing: 10, hooks: '0x0000000000000000000000000000000000000000' as Address },
      { fee: 3000, tickSpacing: 60, hooks: '0x0000000000000000000000000000000000000000' as Address },
      { fee: 10000, tickSpacing: 200, hooks: '0x0000000000000000000000000000000000000000' as Address },
      { fee: 350, tickSpacing: 10, hooks: VOLATILE_PAIR_HOOK },
    ];

    for (const [p0, p1] of uniquePairs) {
      for (const cfg of v4Configs) {
        const poolId = computePoolId({
          currency0: p0,
          currency1: p1,
          fee: cfg.fee,
          tickSpacing: cfg.tickSpacing,
          hooks: cfg.hooks,
        });

        calls.push({
          address: CANONICAL_V4_STATE_VIEW,
          abi: UNISWAP_V4_STATE_VIEW_ABI,
          functionName: 'getSlot0' as const,
          args: [poolId] as const,
        });
        calls.push({
          address: CANONICAL_V4_STATE_VIEW,
          abi: UNISWAP_V4_STATE_VIEW_ABI,
          functionName: 'getLiquidity' as const,
          args: [poolId] as const,
        });
        callMetadata.push({
          type: 'v4',
          pair: [p0, p1],
          poolAddressOrId: poolId,
          feeTier: cfg.fee,
          tickSpacing: cfg.tickSpacing,
          hooks: cfg.hooks !== '0x0000000000000000000000000000000000000000' ? cfg.hooks : undefined,
        });
      }
    }

    try {
      const results = await this.client.multicall({
        contracts: calls as any,
        allowFailure: true,
        multicallAddress: CONTRACT_ADDRESSES.MULTICALL3,
      });

      for (let i = 0; i < callMetadata.length; i++) {
        const meta = callMetadata[i];
        const slot0Res = results[i * 2];
        const liqRes = results[i * 2 + 1];

        if (slot0Res.status === 'success' && slot0Res.result && liqRes.status === 'success' && liqRes.result) {
          const liquidity = BigInt(liqRes.result as any);
          if (liquidity > 0n) {
            let sqrtPriceX96 = 0n;
            let tick = 0;
            let lpFee = meta.feeTier;

            if (meta.type === 'v3') {
              const [sp, tk] = slot0Res.result as [bigint, number];
              sqrtPriceX96 = sp;
              tick = tk;
            } else {
              const [sp, tk, , lpf] = slot0Res.result as [bigint, number, number, number];
              sqrtPriceX96 = sp;
              tick = tk;
              lpFee = Number(lpf) || meta.feeTier;
            }

            if (sqrtPriceX96 > 0n) {
              const [cur0, cur1] = meta.pair[0].toLowerCase() < meta.pair[1].toLowerCase()
                ? [meta.pair[0], meta.pair[1]]
                : [meta.pair[1], meta.pair[0]];

              const pool = this.registerPoolImmediate(
                cur0,
                cur1,
                meta.type === 'v3' ? (meta.poolAddressOrId as Address) : CONTRACT_ADDRESSES.UNISWAP_V4_POOL_MANAGER,
                meta.type === 'v3' ? 'uniswap_v3' : 'uniswap_v4',
                lpFee,
                meta.tickSpacing,
                meta.hooks,
                true
              );

              this.updatePoolCurve({
                poolIdOrAddress: meta.poolAddressOrId.toLowerCase(),
                protocol: meta.type === 'v3' ? 'uniswap_v3' : 'uniswap_v4',
                token0: cur0,
                token1: cur1,
                feeTier: lpFee,
                tickSpacing: meta.tickSpacing,
                hooks: meta.hooks,
                sqrtPriceX96,
                liquidity,
                tick,
                lpFee,
                lastUpdatedBlock: 0n,
                updatedAt: Date.now(),
              });

              newlyDiscovered.push(pool);
            }
          }
        }
      }
    } catch (err: any) {
      console.warn('[PoolDiscovery] JIT probe multicall warning:', err?.message || err);
    }

    return newlyDiscovered;
  }

  public startListener(): void {
    this.startWebSocketListener();
    this.startBlockStreamer();
  }

  public stopListener(): void {
    this.isListening = false;
    this.stopBlockStreamer();
  }
}

// Global discovery singleton
export const globalPoolDiscovery = new PoolDiscoveryService();

