import {
  createPublicClient,
  encodeAbiParameters,
  getAddress,
  http,
  keccak256,
  parseAbi,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { CONTRACT_ADDRESSES, ROBINHOOD_CHAIN, createRobinhoodClient } from '../config.js';

export const UNISWAP_V4_STATE_VIEW_ABI = parseAbi([
  'function getSlot0(bytes32 poolId) external view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
  'function getLiquidity(bytes32 poolId) external view returns (uint128 liquidity)',
]);

export interface V4PoolSlot0 {
  sqrtPriceX96: bigint;
  tick: number;
  protocolFee: number;
  lpFee: number; // in hundredths of a pip (e.g. 500 = 5 bps = 0.05%)
  lpFeeBps: number; // e.g. 5.0 bps
}

export interface V4PoolKey {
  currency0: Address;
  currency1: Address;
  fee?: number;
  tickSpacing?: number;
  hooks?: Address;
}

// Uniswap v4 Dynamic Fee Flag in PoolKey.fee: 0x800000 (8388608)
export const DYNAMIC_FEE_FLAG = 0x800000;

// 1000ms TTL in-memory cache for v4 pool state & lpFee
const v4Slot0Cache = new Map<string, { timestamp: number; slot0: V4PoolSlot0 }>();
const V4_CACHE_TTL_MS = 1000;

let defaultClient: PublicClient | undefined;
function getDefaultClient(): PublicClient {
  if (!defaultClient) {
    defaultClient = createRobinhoodClient();
  }
  return defaultClient;
}

/**
 * Computes canonical Uniswap v4 PoolId from PoolKey parameters (supports positional args or object)
 */
export function computePoolId(
  currencyAOrKey: Address | V4PoolKey,
  currencyB?: Address,
  fee: number = 500,
  tickSpacing: number = 10,
  hooks: Address = '0x0000000000000000000000000000000000000000'
): Hex {
  let cA: Address;
  let cB: Address;
  let f = fee;
  let ts = tickSpacing;
  let h = hooks;

  if (typeof currencyAOrKey === 'object' && currencyAOrKey !== null && 'currency0' in currencyAOrKey) {
    cA = currencyAOrKey.currency0;
    cB = currencyAOrKey.currency1;
    f = currencyAOrKey.fee ?? 500;
    ts = currencyAOrKey.tickSpacing ?? 10;
    h = currencyAOrKey.hooks ?? '0x0000000000000000000000000000000000000000';
  } else {
    cA = currencyAOrKey as Address;
    cB = currencyB as Address;
  }

  // Ensure checksummed addresses
  const addrA = getAddress(cA);
  const addrB = getAddress(cB);
  const hooksAddr = getAddress(h);

  const [currency0, currency1] =
    addrA.toLowerCase() < addrB.toLowerCase() ? [addrA, addrB] : [addrB, addrA];

  return keccak256(
    encodeAbiParameters(
      [
        { name: 'currency0', type: 'address' },
        { name: 'currency1', type: 'address' },
        { name: 'fee', type: 'uint24' },
        { name: 'tickSpacing', type: 'int24' },
        { name: 'hooks', type: 'address' },
      ],
      [currency0, currency1, f, ts, hooksAddr]
    )
  );
}

/**
 * Reads live Uniswap v4 pool slot0 & dynamic lpFee via StateView
 */
export async function readV4PoolSlot0(
  clientOrPool: PublicClient | Hex | V4PoolKey,
  poolIdOrKey?: Hex | V4PoolKey
): Promise<V4PoolSlot0> {
  let client: PublicClient;
  let poolId: Hex;

  if (clientOrPool && typeof (clientOrPool as any).readContract === 'function') {
    client = clientOrPool as PublicClient;
    if (typeof poolIdOrKey === 'string') {
      poolId = poolIdOrKey;
    } else {
      poolId = computePoolId(poolIdOrKey as V4PoolKey);
    }
  } else {
    client = getDefaultClient();
    if (typeof clientOrPool === 'string') {
      poolId = clientOrPool as Hex;
    } else {
      poolId = computePoolId(clientOrPool as V4PoolKey);
    }
  }

  const cached = v4Slot0Cache.get(poolId.toLowerCase());
  if (cached && Date.now() - cached.timestamp < V4_CACHE_TTL_MS) {
    return cached.slot0;
  }

  try {
    const [sqrtPriceX96, tick, protocolFee, lpFee] = await client.readContract({
      address: CONTRACT_ADDRESSES.UNISWAP_V4_STATE_VIEW,
      abi: UNISWAP_V4_STATE_VIEW_ABI,
      functionName: 'getSlot0',
      args: [poolId],
    });

    const slot0: V4PoolSlot0 = {
      sqrtPriceX96,
      tick,
      protocolFee,
      lpFee: Number(lpFee) || 500,
      lpFeeBps: (Number(lpFee) || 500) / 100,
    };
    v4Slot0Cache.set(poolId.toLowerCase(), { timestamp: Date.now(), slot0 });
    return slot0;
  } catch {
    const fallbackSlot0: V4PoolSlot0 = {
      sqrtPriceX96: 0n,
      tick: 0,
      protocolFee: 0,
      lpFee: 500,
      lpFeeBps: 5.0,
    };
    return fallbackSlot0;
  }
}

/**
 * Batch-reads multiple live Uniswap v4 pool lpFee states in a single Multicall3 call
 */
export async function batchReadV4PoolFees(
  clientOrPools: PublicClient | (Hex | V4PoolKey)[],
  poolIdsOrNothing?: (Hex | V4PoolKey)[]
): Promise<number[]> {
  let client: PublicClient;
  let rawPools: (Hex | V4PoolKey)[];

  if (clientOrPools && typeof (clientOrPools as any).multicall === 'function') {
    client = clientOrPools as PublicClient;
    rawPools = poolIdsOrNothing || [];
  } else {
    client = getDefaultClient();
    rawPools = (clientOrPools as (Hex | V4PoolKey)[]) || [];
  }

  const poolIds: Hex[] = rawPools.map((p) => (typeof p === 'string' ? p : computePoolId(p)));
  if (poolIds.length === 0) return [];

  const calls = poolIds.map((poolId) => ({
    address: CONTRACT_ADDRESSES.UNISWAP_V4_STATE_VIEW,
    abi: UNISWAP_V4_STATE_VIEW_ABI,
    functionName: 'getSlot0' as const,
    args: [poolId] as const,
  }));

  try {
    const results = await client.multicall({
      contracts: calls as any,
      allowFailure: true,
      multicallAddress: CONTRACT_ADDRESSES.MULTICALL3,
    });

    const feeList: number[] = [];
    for (let i = 0; i < poolIds.length; i++) {
      const res = results[i];
      if (res.status === 'success' && res.result) {
        const [, , , lpFee] = res.result as [bigint, number, number, number];
        feeList.push(Number(lpFee) || 500);
      } else {
        feeList.push(500);
      }
    }
    return feeList;
  } catch {
    return poolIds.map(() => 500);
  }
}

/**
 * Convenience helper to read live fee for a token pair
 */
export async function getLiveV4PoolFee(
  client: PublicClient,
  tokenA: Address,
  tokenB: Address,
  defaultFee: number = 500
): Promise<number> {
  try {
    const poolId = computePoolId(tokenA, tokenB, defaultFee);
    const slot0 = await readV4PoolSlot0(client, poolId);
    return slot0.lpFee;
  } catch {
    return defaultFee;
  }
}

export interface V4PoolFullState {
  poolId: Hex;
  isInitialized: boolean;
  liquidity: bigint;
  sqrtPriceX96: bigint;
  tick: number;
  protocolFee: number;
  lpFee: number; // in hundredths of a pip (e.g. 350 = 3.5 bps)
  lpFeeBps: number;
}

/**
 * Reads full live Uniswap v4 pool state (slot0 and liquidity) via StateView
 */
export async function readV4PoolFullState(
  clientOrPool: PublicClient | Hex | V4PoolKey,
  poolIdOrKey?: Hex | V4PoolKey
): Promise<V4PoolFullState> {
  let client: PublicClient;
  let poolId: Hex;

  if (clientOrPool && typeof (clientOrPool as any).readContract === 'function') {
    client = clientOrPool as PublicClient;
    if (typeof poolIdOrKey === 'string') {
      poolId = poolIdOrKey;
    } else {
      poolId = computePoolId(poolIdOrKey as V4PoolKey);
    }
  } else {
    client = getDefaultClient();
    if (typeof clientOrPool === 'string') {
      poolId = clientOrPool as Hex;
    } else {
      poolId = computePoolId(clientOrPool as V4PoolKey);
    }
  }

  try {
    const [slot0Data, liquidity] = await Promise.all([
      client.readContract({
        address: CONTRACT_ADDRESSES.UNISWAP_V4_STATE_VIEW,
        abi: UNISWAP_V4_STATE_VIEW_ABI,
        functionName: 'getSlot0',
        args: [poolId],
      }),
      client.readContract({
        address: CONTRACT_ADDRESSES.UNISWAP_V4_STATE_VIEW,
        abi: UNISWAP_V4_STATE_VIEW_ABI,
        functionName: 'getLiquidity',
        args: [poolId],
      }),
    ]);

    const [sqrtPriceX96, tick, protocolFee, lpFee] = slot0Data;
    const effectiveFee = Number(lpFee) || 350; // default 3.5 bps if dynamic
    return {
      poolId,
      isInitialized: liquidity > 0n && sqrtPriceX96 > 0n,
      liquidity,
      sqrtPriceX96,
      tick,
      protocolFee,
      lpFee: effectiveFee,
      lpFeeBps: effectiveFee / 100,
    };
  } catch {
    return {
      poolId,
      isInitialized: false,
      liquidity: 0n,
      sqrtPriceX96: 0n,
      tick: 0,
      protocolFee: 0,
      lpFee: 350,
      lpFeeBps: 3.5,
    };
  }
}

/**
 * Simulates exact mathematical output for an input amount on Uniswap v4
 * using concentrated liquidity math and deducting hook hidden cuts if present.
 */
export function simulateV4SwapOutput(
  amountIn: bigint,
  sqrtPriceX96: bigint,
  liquidity: bigint,
  lpFee: number = 350,
  zeroForOne: boolean = true,
  hookHiddenCutBps: number = 0
): bigint {
  if (amountIn <= 0n || liquidity <= 0n || sqrtPriceX96 <= 0n) return 0n;

  // lpFee is in hundredths of a pip: feeFraction = lpFee / 1,000,000
  const feeNumerator = 1000000n - BigInt(lpFee);
  const amountInAfterFee = (amountIn * feeNumerator) / 1000000n;
  if (amountInAfterFee <= 0n) return 0n;

  const Q96 = 1n << 96n;
  let amountOut = 0n;

  if (zeroForOne) {
    // token0 -> token1
    const product = (amountInAfterFee * sqrtPriceX96) / Q96;
    const denominator = liquidity + product;
    if (denominator <= 0n) return 0n;
    const sqrtPriceNextX96 = (liquidity * sqrtPriceX96) / denominator;
    const deltaSqrtP = sqrtPriceX96 - sqrtPriceNextX96;
    amountOut = (liquidity * deltaSqrtP) / Q96;
  } else {
    // token1 -> token0
    const deltaSqrtP = (amountInAfterFee * Q96) / liquidity;
    const sqrtPriceNextX96 = sqrtPriceX96 + deltaSqrtP;
    const denominator = (sqrtPriceX96 * sqrtPriceNextX96) / Q96;
    if (denominator <= 0n) return 0n;
    amountOut = (liquidity * deltaSqrtP) / denominator;
  }

  // Deduct hook hidden cut if applicable (e.g. 15 bps afterSwapReturnsDelta)
  if (hookHiddenCutBps > 0 && amountOut > 0n) {
    const cut = (amountOut * BigInt(hookHiddenCutBps)) / 10000n;
    amountOut = amountOut > cut ? amountOut - cut : 0n;
  }

  return amountOut;
}
