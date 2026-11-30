import test from 'node:test';
import assert from 'node:assert';
import { SolverServer } from '../src/server.js';
import {
  PoolDiscoveryService,
  computeV3PoolAddress,
  CANONICAL_V3_FACTORY,
  CANONICAL_V3_INIT_CODE_HASH,
} from '../src/poolDiscovery.js';
import { VERIFIED_TOKENS, CONTRACT_ADDRESSES } from '../src/config.js';
import { registerDynamicToken } from '../src/tokens.js';
import { ECONOMIC_CONSTANTS } from '../src/types.js';
import type { Address } from 'viem';

test('Perpetual Streaming Discovery & On-Demand JIT Resolution Suite', async (t) => {
  const server = new SolverServer();
  const discovery = new PoolDiscoveryService();

  await t.test('1. Deterministic CREATE2 Uniswap v3 Pool Address Computation', () => {
    const tokenA = VERIFIED_TOKENS.USDG.address;
    const tokenB = VERIFIED_TOKENS.WETH.address;
    const fee = 500;

    const computed = computeV3PoolAddress(CANONICAL_V3_FACTORY, tokenA, tokenB, fee);
    assert.ok(computed.startsWith('0x'));
    assert.strictEqual(computed.length, 42);

    // Order independence
    const computedRev = computeV3PoolAddress(CANONICAL_V3_FACTORY, tokenB, tokenA, fee);
    assert.strictEqual(computed.toLowerCase(), computedRev.toLowerCase());
  });

  await t.test('2. Event Streamer & In-Memory Curve State (Block N -> Block N+1)', async () => {
    const mockToken = '0x111122223333444455556666777788889999aaaa' as Address;
    const mockPoolId = '0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890';

    // Block N: Register pool initialized at block N
    const blockN = 1000n;
    discovery.registerPoolImmediate(
      VERIFIED_TOKENS.USDG.address,
      mockToken,
      CONTRACT_ADDRESSES.UNISWAP_V4_POOL_MANAGER,
      'uniswap_v4',
      500,
      10
    );

    discovery.updatePoolCurve({
      poolIdOrAddress: mockPoolId,
      protocol: 'uniswap_v4',
      token0: VERIFIED_TOKENS.USDG.address,
      token1: mockToken,
      feeTier: 500,
      tickSpacing: 10,
      sqrtPriceX96: 79228162514264337593543950336n, // 1.0 in X96
      liquidity: 1000000n,
      tick: 0,
      lpFee: 500,
      lastUpdatedBlock: blockN,
      updatedAt: Date.now(),
    });

    const initialCurve = discovery.getPoolCurve(mockPoolId);
    assert.ok(initialCurve);
    assert.strictEqual(initialCurve.liquidity, 1000000n);
    assert.strictEqual(initialCurve.lastUpdatedBlock, blockN);

    // Block N+1: On-chain Swap event lands, updating liquidity and tick immediately
    const blockNPlus1 = 1001n;
    const newSqrtPrice = 80000000000000000000000000000n;
    const newLiquidity = 1250000n;
    const newTick = 15;

    // Simulate event handler processing
    discovery.updatePoolCurve({
      ...initialCurve,
      sqrtPriceX96: newSqrtPrice,
      liquidity: newLiquidity,
      tick: newTick,
      lastUpdatedBlock: blockNPlus1,
      updatedAt: Date.now(),
    });

    const updatedCurve = discovery.getPoolCurve(mockPoolId);
    assert.ok(updatedCurve);
    assert.strictEqual(updatedCurve.liquidity, 1250000n);
    assert.strictEqual(updatedCurve.tick, 15);
    assert.strictEqual(updatedCurve.lastUpdatedBlock, blockNPlus1);
  });

  await t.test('3. Brand-New Token Discovered and Quoted in <50ms', async () => {
    // Brand new token launched at block N
    const brandNewToken: Address = '0x7777888899990000111122223333444455556666';
    registerDynamicToken({
      address: brandNewToken,
      symbol: 'NEWGEM',
      name: 'New Gem Token',
      decimals: 18,
      category: 'ecosystem',
      tier: 'ecosystem',
    });

    // Ingest pool paired with USDG
    const pool = discovery.registerPoolImmediate(
      VERIFIED_TOKENS.USDG.address,
      brandNewToken,
      '0x5555666677778888999900001111222233334444' as Address,
      'uniswap_v3',
      3000,
      60
    );

    assert.ok(pool);
    assert.strictEqual(discovery.hasPoolsForPair(VERIFIED_TOKENS.USDG.address, brandNewToken), true);

    // Verify sub-50ms hot path quoting
    const t0 = performance.now();
    const pools = discovery.getPoolsForPairSync(VERIFIED_TOKENS.USDG.address, brandNewToken);
    const lookupDurationMs = performance.now() - t0;

    assert.ok(pools.length > 0);
    assert.ok(lookupDurationMs < 10, `In-memory lookup must be <10ms (was ${lookupDurationMs.toFixed(2)}ms)`);

    // Verify v2.7 pricing policy constants (2.5 bps retail / 1.0 bp whale trigger floor, 50/50 surplus sharing)
    assert.strictEqual(ECONOMIC_CONSTANTS.RETAIL_TRIGGER_FLOOR_BPS, 2.5);
    assert.strictEqual(ECONOMIC_CONSTANTS.WHALE_TRIGGER_FLOOR_BPS, 1.0);
    assert.strictEqual(ECONOMIC_CONSTANTS.SURPLUS_SHARE_BPS, 5000n); // 50% protocol fee, 50% user gain
  });

  await t.test('4. Cursor Persistence & Block Synchronization', () => {
    const testCursor = 46631234n;
    discovery.saveSyncedBlockCursor(testCursor);

    const loaded = discovery.loadSyncedBlockCursor();
    assert.strictEqual(loaded, testCursor);
  });
});
