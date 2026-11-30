import test from 'node:test';
import assert from 'node:assert';
import { SolverServer } from '../src/server.js';
import { PoolDiscoveryService, globalPoolDiscovery } from '../src/poolDiscovery.js';
import { VERIFIED_TOKENS, CONTRACT_ADDRESSES } from '../src/config.js';
import type { Address } from 'viem';

test('TapeRouter v2.4 Solver & Execution Stack Upgrades', async (t) => {
  const server = new SolverServer();
  const quoter = server.getQuoter();
  const optimizer = server.getOptimizer();

  await t.test('1. Real-Time Pool Discovery & Sanity Indexer', async () => {
    const discovery = new PoolDiscoveryService();

    // Verify token sanity check on verified token (NVDA)
    const sanityNVDA = await discovery.verifyTokenSanity(VERIFIED_TOKENS.NVDA.address);
    assert.strictEqual(sanityNVDA.isSanityOk, true);
    assert.strictEqual(sanityNVDA.symbol, 'NVDA');
    assert.strictEqual(sanityNVDA.decimals, 18);

    // Verify rejection of non-contract / empty address
    const fakeEoa = '0x1234567890123456789012345678901234567890' as Address;
    const sanityFake = await discovery.verifyTokenSanity(fakeEoa);
    assert.strictEqual(sanityFake.isSanityOk, false);

    // Register a mock meme token pool paired with NVDA
    const mockMemeToken = '0x9999999999999999999999999999999999999999' as Address;
    const mockPool = '0x8888888888888888888888888888888888888888' as Address;

    // Direct cache registration
    await discovery.getCache().setPools(
      discovery.getPairKey(VERIFIED_TOKENS.NVDA.address, mockMemeToken),
      [{
        poolAddress: mockPool,
        token0: VERIFIED_TOKENS.NVDA.address,
        token1: mockMemeToken,
        protocol: 'uniswap_v3',
        feeTier: 3000,
        tickSpacing: 60,
        discoveredAt: Date.now(),
        isVerifiedSanity: true,
        baseTokenSymbol: 'NVDA',
        pairedTokenSymbol: 'DOGE_MEME',
      }]
    );

    const pools = await discovery.getPoolsForPair(VERIFIED_TOKENS.NVDA.address, mockMemeToken);
    assert.strictEqual(pools.length, 1);
    assert.strictEqual(pools[0].poolAddress, mockPool);
    assert.strictEqual(pools[0].pairedTokenSymbol, 'DOGE_MEME');
  });

  await t.test('2. User-Sovereign Slippage (up to 10,000 bps for Stock Squeeze)', async () => {
    // 300 bps slippage (3.0% squeeze)
    const res300 = await server.handleQuoteRequest({
      tokenIn: VERIFIED_TOKENS.USDG.address,
      tokenOut: VERIFIED_TOKENS.NVDA.address,
      amountIn: '10000000', // $10 USDG
      slippageBps: 300,
    });
    assert.ok(res300.expectedOut);
    assert.ok(res300.minUserOut);
    assert.ok(BigInt(res300.minUserOut) < BigInt(res300.expectedOut));

    // 1000 bps slippage (10.0% massive volatility squeeze)
    const res1000 = await server.handleQuoteRequest({
      tokenIn: VERIFIED_TOKENS.USDG.address,
      tokenOut: VERIFIED_TOKENS.NVDA.address,
      amountIn: '10000000',
      slippageBps: 1000,
    });
    assert.ok(res1000.expectedOut);
    assert.ok(BigInt(res1000.minUserOut) < BigInt(res300.minUserOut));

    // 10,000 bps (100% full sovereign limit) accepted without throwing
    const res10000 = await server.handleQuoteRequest({
      tokenIn: VERIFIED_TOKENS.USDG.address,
      tokenOut: VERIFIED_TOKENS.NVDA.address,
      amountIn: '10000000',
      slippageBps: 10000,
    });
    assert.strictEqual(res10000.minUserOut, '0');

    // Reject out-of-range (>10000 bps)
    await assert.rejects(
      async () => {
        await server.handleQuoteRequest({
          tokenIn: VERIFIED_TOKENS.USDG.address,
          tokenOut: VERIFIED_TOKENS.NVDA.address,
          amountIn: '10000000',
          slippageBps: 99999,
        });
      },
      (err: any) => err.code === 'SLIPPAGE_OUT_OF_RANGE'
    );
  });

  await t.test('3. 2-Hop Composite Split Route Generation', async () => {
    // Test 2-hop composite route simulation via WETH / USDG / Stock hub
    const quotes = await quoter.getQuotesForAmount(
      VERIFIED_TOKENS.WETH.address,
      VERIFIED_TOKENS.NVDA.address,
      1000000000000000000n // 1 WETH
    );

    assert.ok(quotes.length > 0);
    const twoHop = quotes.find((q) => q.isTwoHop);
    assert.ok(twoHop, 'Must generate 2-hop liquidity bridge quote');
    assert.ok(twoHop.bridgeTokenAddress);
    assert.ok(twoHop.leg1Out && twoHop.leg1Out > 0n);

    // Optimize 2-hop route
    const opt = optimizer.optimize(
      VERIFIED_TOKENS.WETH.address,
      VERIFIED_TOKENS.NVDA.address,
      1000000000000000000n,
      2500,
      twoHop.amountOut,
      [twoHop],
      CONTRACT_ADDRESSES.DEFAULT_TAPE_ROUTER
    );

    assert.ok(opt.routeSteps.length >= 2, '2-Hop route must have at least 2 execution steps');
    assert.strictEqual(opt.routeSteps[0].approvalToken.toLowerCase(), VERIFIED_TOKENS.WETH.address.toLowerCase());
    assert.strictEqual(opt.routeSteps[1].approvalToken.toLowerCase(), twoHop.bridgeTokenAddress.toLowerCase());
  });
});
