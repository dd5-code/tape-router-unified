import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isAddress, isHex, decodeFunctionData, parseAbi } from 'viem';
import { getMarketRegime, getRegimeDetails, type MarketRegime } from '../src/regime.js';
import { computePoolId, readV4PoolSlot0, batchReadV4PoolFees } from '../src/venues/uniswapV4.js';
import { ROBINHOOD_CHAIN_TOKENS, resolveToken } from '../src/tokens.js';
import { SolverServer } from '../src/server.js';
import { CONTRACT_ADDRESSES } from '../src/config.js';

const TAPE_ROUTER_ABI = parseAbi([
  'struct RouteStep { address target; address approvalToken; uint256 approvalAmount; bytes callData; }',
  'struct SwapParams { address tokenIn; address tokenOut; uint256 amountIn; uint256 minBaselineOut; uint256 minUserOut; address partnerTreasury; RouteStep[] routes; uint256 nonce; uint256 deadline; bytes quoteSignature; }',
  'function swap(SwapParams params) external returns (uint256 netUserOut, uint256 totalFee)',
]);

describe('v2.2 Market-Hours & Volatility Regime Engine Tests', () => {
  it('classifies REGULAR_HOURS accurately (e.g. Wednesday 11:30 ET)', () => {
    // 2026-11-18 is a Wednesday. 11:30 ET = 16:30 UTC
    const date = new Date('2026-11-18T16:30:00Z');
    const details = getMarketRegime(date);
    assert.equal(details.marketRegime, 'REGULAR_HOURS');
    assert.equal(details.tickDriftBufferBps, 1.5);
    assert.equal(details.bufferMultiplier, 99985n);
    assert.equal(details.staleTickArbitragePriority, false);
    assert.equal(details.boost2HopBridge, false);
  });

  it('classifies OPEN_CLOSE_VOLATILITY during morning open gap (e.g. Wednesday 09:30 ET)', () => {
    // 09:30 ET = 14:30 UTC
    const date = new Date('2026-11-18T14:30:00Z');
    const details = getMarketRegime(date);
    assert.equal(details.marketRegime, 'OPEN_CLOSE_VOLATILITY');
    assert.equal(details.tickDriftBufferBps, 3.5);
    assert.equal(details.bufferMultiplier, 99965n);
    assert.equal(details.staleTickArbitragePriority, true);
    assert.equal(details.boost2HopBridge, false);
  });

  it('classifies OPEN_CLOSE_VOLATILITY during closing volatility (e.g. Wednesday 15:55 ET)', () => {
    // 15:55 ET = 20:55 UTC
    const date = new Date('2026-11-18T20:55:00Z');
    const details = getMarketRegime(date);
    assert.equal(details.marketRegime, 'OPEN_CLOSE_VOLATILITY');
    assert.equal(details.tickDriftBufferBps, 3.5);
    assert.equal(details.bufferMultiplier, 99965n);
    assert.equal(details.staleTickArbitragePriority, true);
  });

  it('classifies EXTENDED_HOURS during overnight sessions (e.g. Wednesday 20:00 ET)', () => {
    // 20:00 ET = Thursday 01:00 UTC
    const date = new Date('2026-11-19T01:00:00Z');
    const details = getMarketRegime(date);
    assert.equal(details.marketRegime, 'EXTENDED_HOURS');
    assert.equal(details.tickDriftBufferBps, 4.0);
    assert.equal(details.bufferMultiplier, 99960n);
    assert.equal(details.boost2HopBridge, true);
  });

  it('classifies EXTENDED_HOURS on weekends (e.g. Saturday 14:00 ET)', () => {
    // 2026-11-21 is Saturday. 14:00 ET = 19:00 UTC
    const date = new Date('2026-11-21T19:00:00Z');
    const details = getMarketRegime(date);
    assert.equal(details.marketRegime, 'EXTENDED_HOURS');
    assert.equal(details.tickDriftBufferBps, 4.0);
    assert.equal(details.boost2HopBridge, true);
  });

  it('provides correct regime details for all three regimes', () => {
    const reg = getRegimeDetails('REGULAR_HOURS');
    assert.equal(reg.tickDriftBufferBps, 1.5);
    const vol = getRegimeDetails('OPEN_CLOSE_VOLATILITY');
    assert.equal(vol.tickDriftBufferBps, 3.5);
    const ext = getRegimeDetails('EXTENDED_HOURS');
    assert.equal(ext.tickDriftBufferBps, 4.0);
  });
});

describe('Live Uniswap v4 Dynamic Hook Fee Reader Tests', () => {
  it('computes deterministic poolId matching Uniswap v4 PoolKey keccak256', () => {
    const poolId = computePoolId({
      currency0: ROBINHOOD_CHAIN_TOKENS.USDG.address,
      currency1: ROBINHOOD_CHAIN_TOKENS.NVDA.address,
      fee: 500,
      tickSpacing: 10,
      hooks: '0x0000000000000000000000000000000000000000',
    });
    assert.ok(isHex(poolId));
    assert.equal(poolId.length, 66); // 32 bytes hex with 0x prefix
  });

  it('reads live slot0 state or fallback gracefully via StateView', async () => {
    const slot0 = await readV4PoolSlot0({
      currency0: ROBINHOOD_CHAIN_TOKENS.USDG.address,
      currency1: ROBINHOOD_CHAIN_TOKENS.NVDA.address,
      fee: 500,
      tickSpacing: 10,
      hooks: '0x0000000000000000000000000000000000000000',
    });
    assert.ok(typeof slot0.lpFee === 'number');
    assert.ok(slot0.lpFee >= 100); // at least 100 (1 bps)
    assert.ok(typeof slot0.tick === 'number');
  });

  it('batch reads multiple v4 pool fees simultaneously via Multicall3', async () => {
    const fees = await batchReadV4PoolFees([
      {
        currency0: ROBINHOOD_CHAIN_TOKENS.USDG.address,
        currency1: ROBINHOOD_CHAIN_TOKENS.NVDA.address,
        fee: 500,
        tickSpacing: 10,
        hooks: '0x0000000000000000000000000000000000000000',
      },
      {
        currency0: ROBINHOOD_CHAIN_TOKENS.USDG.address,
        currency1: ROBINHOOD_CHAIN_TOKENS.SPY.address,
        fee: 500,
        tickSpacing: 10,
        hooks: '0x0000000000000000000000000000000000000000',
      },
    ]);
    assert.equal(fees.length, 2);
    assert.ok(fees[0] >= 100);
    assert.ok(fees[1] >= 100);
  });
});

describe('1-Click Multi-Stock Portfolio Basket Swaps & Token Registry Tests', () => {
  it('resolves all 21 Robinhood Chain registered tokens by symbol and address', async () => {
    const symbols = [
      'USDG', 'USDC', 'WETH', 'cbBTC',
      'NVDA', 'SPY', 'TSLA', 'AAPL', 'QQQ', 'MSFT',
      'AMZN', 'META', 'COIN', 'MSTR', 'AMD', 'GOOGL',
      'MU', 'TSM', 'HIMS', 'PLTR', 'INTC'
    ];
    for (const sym of symbols) {
      const token = await resolveToken(sym);
      assert.ok(token);
      assert.ok(isAddress(token.address));
      assert.equal(token.symbol.toUpperCase(), sym.toUpperCase());

      // Resolve by address
      const byAddr = await resolveToken(token.address);
      assert.equal(byAddr.address.toLowerCase(), token.address.toLowerCase());
    }
  });

  it('rejects invalid token symbols', async () => {
    await assert.rejects(
      async () => resolveToken('INVALID_FAKE_TICKER_XYZ'),
      /Unrecognized token symbol/
    );
  });

  it('generates an atomic 3-stock basket quote (NVDA 40%, SPY 40%, TSLA 20%)', async () => {
    const server = new SolverServer();
    const res = await server.handleBasketQuoteRequest({
      fromToken: 'USDG',
      amountIn: '100000000', // 100 USDG ($100)
      allocations: [
        { toToken: 'NVDA', weightBps: 4000 },
        { toToken: 'SPY', weightBps: 4000 },
        { toToken: 'TSLA', weightBps: 2000 },
      ],
      userAddress: '0x0000000000000000000000000000000000000001',
      slippageBps: 50,
    });

    assert.equal(res.fromAmount, '100000000');
    assert.equal(res.totalWeightBps, 10000);
    assert.equal(res.legs.length, 3);
    assert.ok(isAddress(res.routerAddress));
    assert.equal(
      res.routerAddress.toLowerCase(),
      CONTRACT_ADDRESSES.DEFAULT_TAPE_ROUTER.toLowerCase()
    );
    assert.ok(res.marketRegime);
    assert.ok(res.tickDriftBufferBps > 0);

    // Verify legs
    assert.equal(res.legs[0].symbol, 'NVDA');
    assert.equal(res.legs[0].weightBps, 4000);
    assert.ok(BigInt(res.legs[0].expectedOut) > 0n);
    assert.ok(BigInt(res.legs[0].minUserOut) > 0n);

    assert.equal(res.legs[1].symbol, 'SPY');
    assert.equal(res.legs[1].weightBps, 4000);

    assert.equal(res.legs[2].symbol, 'TSLA');
    assert.equal(res.legs[2].weightBps, 2000);

    // Verify calldata targets TapeRouter.swap
    assert.ok(isHex(res.tx.data));
    const decoded = decodeFunctionData({
      abi: TAPE_ROUTER_ABI,
      data: res.tx.data,
    });
    assert.equal(decoded.functionName, 'swap');
    const params = decoded.args[0] as any;
    assert.equal(params.amountIn, 100000000n);
    assert.ok(params.minBaselineOut > 0n, 'minBaselineOut must be > 0n for leg 0');
    assert.ok(params.routes.length >= 3, 'Should have at least 3 routes for 3 legs');
  });

  it('generates an atomic 7-stock Magnificent 7 basket quote across arbitrary equities', async () => {
    const server = new SolverServer();
    const res = await server.handleBasketQuoteRequest({
      fromToken: 'USDG',
      amountIn: '500000000', // 500 USDG ($500)
      allocations: [
        { toToken: 'NVDA', weightBps: 2000 },
        { toToken: 'AAPL', weightBps: 2000 },
        { toToken: 'MSFT', weightBps: 1500 },
        { toToken: 'AMZN', weightBps: 1500 },
        { toToken: 'META', weightBps: 1000 },
        { toToken: 'GOOGL', weightBps: 1000 },
        { toToken: 'TSLA', weightBps: 1000 },
      ],
      userAddress: '0x0000000000000000000000000000000000000001',
      slippageBps: 50,
    });

    assert.equal(res.legs.length, 7);
    assert.equal(res.totalWeightBps, 10000);

    // Decode atomic calldata
    const decoded = decodeFunctionData({
      abi: TAPE_ROUTER_ABI,
      data: res.tx.data,
    });
    assert.equal(decoded.functionName, 'swap');
    const params = decoded.args[0] as any;
    assert.equal(params.amountIn, 500000000n);
    assert.ok(params.routes.length >= 7, 'Must have at least 7 route steps');
  });

  it('rejects basket allocations with sum !== 10000', async () => {
    const server = new SolverServer();
    await assert.rejects(
      async () =>
        server.handleBasketQuoteRequest({
          fromToken: 'USDG',
          amountIn: '100000000',
          allocations: [
            { toToken: 'NVDA', weightBps: 5000 },
            { toToken: 'SPY', weightBps: 4000 }, // sum 9000 !== 10000
          ],
        }),
      /Allocation weightBps must sum exactly to 10000/
    );
  });

  it('rejects basket allocations with fewer than 2 or more than 8 legs', async () => {
    const server = new SolverServer();
    // 1 leg
    await assert.rejects(
      async () =>
        server.handleBasketQuoteRequest({
          fromToken: 'USDG',
          amountIn: '100000000',
          allocations: [{ toToken: 'NVDA', weightBps: 10000 }],
        }),
      /Allocations must contain between 2 and 8 output tokens/
    );

    // 9 legs
    await assert.rejects(
      async () =>
        server.handleBasketQuoteRequest({
          fromToken: 'USDG',
          amountIn: '100000000',
          allocations: [
            { toToken: 'NVDA', weightBps: 1000 },
            { toToken: 'SPY', weightBps: 1000 },
            { toToken: 'TSLA', weightBps: 1000 },
            { toToken: 'AAPL', weightBps: 1000 },
            { toToken: 'QQQ', weightBps: 1000 },
            { toToken: 'MSFT', weightBps: 1000 },
            { toToken: 'AMZN', weightBps: 1000 },
            { toToken: 'META', weightBps: 1500 },
            { toToken: 'COIN', weightBps: 1500 },
          ],
        }),
      /Allocations must contain between 2 and 8 output tokens/
    );
  });

  it('serves HTTP POST /v1/basket-quote and GET/POST /v1/quote with marketRegime fields', async () => {
    const server = new SolverServer();
    await server.start(3999);

    try {
      // 1. GET /v1/quote contains marketRegime & tickDriftBufferBps
      const getRes = await fetch(
        `http://127.0.0.1:3999/v1/quote?tokenIn=${ROBINHOOD_CHAIN_TOKENS.USDG.address}&tokenOut=${ROBINHOOD_CHAIN_TOKENS.NVDA.address}&amountIn=100000000`
      );
      assert.equal(getRes.status, 200);
      const getData = await getRes.json() as any;
      assert.ok(getData.marketRegime);
      assert.ok(getData.tickDriftBufferBps > 0);

      // 2. POST /v1/quote contains marketRegime & tickDriftBufferBps
      const postQuoteRes = await fetch('http://127.0.0.1:3999/v1/quote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tokenIn: ROBINHOOD_CHAIN_TOKENS.USDG.address,
          tokenOut: ROBINHOOD_CHAIN_TOKENS.NVDA.address,
          amountIn: '100000000',
        }),
      });
      assert.equal(postQuoteRes.status, 200);
      const postQuoteData = await postQuoteRes.json() as any;
      assert.ok(postQuoteData.marketRegime);
      assert.ok(postQuoteData.tickDriftBufferBps > 0);

      // 3. POST /v1/basket-quote
      const basketRes = await fetch('http://127.0.0.1:3999/v1/basket-quote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fromToken: 'USDG',
          amountIn: '250000000',
          allocations: [
            { toToken: 'NVDA', weightBps: 5000 },
            { toToken: 'AMD', weightBps: 5000 },
          ],
        }),
      });
      assert.equal(basketRes.status, 200);
      const basketData = await basketRes.json() as any;
      assert.equal(basketData.legs.length, 2);
      assert.equal(basketData.totalWeightBps, 10000);
      assert.ok(basketData.tx.data);
      assert.ok(basketData.marketRegime);
      assert.ok(basketData.tickDriftBufferBps > 0);
    } finally {
      await server.stop();
    }
  });
});
