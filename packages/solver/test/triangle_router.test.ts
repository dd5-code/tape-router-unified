import { test, describe } from 'node:test';
import assert from 'node:assert';
import { TriangleRouter, USDG_ADDRESS, WETH_ADDRESS } from '../src/triangleRouter.js';
import { SolverServer } from '../src/server.js';
import { getMarketRegime } from '../src/regime.js';
import { ECONOMIC_CONSTANTS, type VenueQuote } from '../src/types.js';
import { CONTRACT_ADDRESSES } from '../src/config.js';

describe('Cross-Stock Multi-Hop Triangle Router (Stock A -> Split Bridge -> Stock B)', () => {
  const routerAddress = CONTRACT_ADDRESSES.DEFAULT_TAPE_ROUTER;
  const regime = getMarketRegime('NVDA/TSLA');

  const NVDA = '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC' as const;
  const TSLA = '0x322F0929c4625eD5bAd873c95208D54E1c003b2d' as const;
  const USDG = USDG_ADDRESS;
  const WETH = WETH_ADDRESS;

  test('isCrossStockOrMultiHop accurately identifies cross-stock pairs lacking direct pools', () => {
    // NVDA -> TSLA with no direct pool quotes
    const quotesNoDirect: VenueQuote[] = [
      {
        venueName: 'Uniswap v3 2-Hop Bridge via USDG',
        protocol: 'uniswap_v3',
        targetAddress: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
        amountIn: 1000000000000000000n,
        amountOut: 500000000000000000n,
        gasEstimate: 220000n,
        priceImpactBps: 10,
        isTwoHop: true,
        bridgeToken: 'USDG',
        bridgeTokenAddress: USDG,
        leg1Out: 150000000n,
      },
    ];

    assert.strictEqual(
      TriangleRouter.isCrossStockOrMultiHop(NVDA, TSLA, quotesNoDirect),
      true,
      'NVDA -> TSLA lacking direct pool must be detected as cross-stock multi-hop'
    );

    // If a direct single pool exists for the pair, return false
    const quotesWithDirect: VenueQuote[] = [
      {
        venueName: 'Uniswap v3 Direct (30 bps)',
        protocol: 'uniswap_v3',
        targetAddress: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
        amountIn: 1000000000000000000n,
        amountOut: 500000000000000000n,
        gasEstimate: 120000n,
        priceImpactBps: 10,
        isTwoHop: false,
      },
    ];

    // Direct pair with USDG (e.g. NVDA -> USDG) having direct pool returns false
    assert.strictEqual(
      TriangleRouter.isCrossStockOrMultiHop(NVDA, USDG, quotesWithDirect),
      false,
      'NVDA -> USDG with direct pool must return false'
    );

    // Direct pair with WETH having direct pool returns false
    assert.strictEqual(
      TriangleRouter.isCrossStockOrMultiHop(WETH, USDG, quotesWithDirect),
      false,
      'WETH -> USDG with direct pool must return false'
    );

    assert.strictEqual(
      TriangleRouter.isCrossStockOrMultiHop(NVDA, TSLA, quotesWithDirect),
      false,
      'If a direct pool exists, direct pool routing should take precedence'
    );
  });

  test('Fast-paths single 2-hop venue for sub-$500 trades without multi-pool split overhead', () => {
    const router = new TriangleRouter();
    const amountIn = 1000000000000000000n; // 1 NVDA (~$150)
    const tradeAmountUSD = 150; // < $500 threshold

    const quotes: VenueQuote[] = [
      {
        venueName: 'Uniswap v3 2-Hop Bridge via USDG',
        protocol: 'uniswap_v3',
        targetAddress: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
        amountIn,
        amountOut: 500000000000000000n, // 0.5 TSLA
        gasEstimate: 195000n,
        priceImpactBps: 5,
        isTwoHop: true,
        bridgeToken: 'USDG',
        bridgeTokenAddress: USDG,
        leg1Out: 150000000n,
        leg1Fee: 500,
        leg2Fee: 3000,
      },
    ];

    const result = router.optimizeTriangleRoute(
      NVDA,
      TSLA,
      amountIn,
      tradeAmountUSD,
      quotes,
      routerAddress,
      regime
    );

    assert.strictEqual(result.routeType, 'multi_hop_triangle');
    assert.strictEqual(result.hops, 2);
    assert.strictEqual(result.isSplitBridge, false);
    assert.strictEqual(result.totalFee, 0n, 'Sub-$500 fast-path trade must have zero protocol fee');
    assert.strictEqual(result.netUserOut, result.baselineOut, 'User receives 100% of baseline output');
    assert.strictEqual(result.allocations.length, 2, 'Must have exactly 2 legs (NVDA -> USDG, USDG -> TSLA)');
    assert.strictEqual(result.routeSteps.length, 2, 'Must have exactly 2 route steps');
  });

  test('Evaluates split bridge for >= $500 trades and captures surplus with 25% protocol fee', () => {
    const router = new TriangleRouter();
    const amountIn = 6500000000000000000n; // ~6.5 NVDA (~$1,000)
    const tradeAmountUSD = 1000; // >= $500 threshold

    const baselineOut = 3250000000000000000n; // 3.25 TSLA baseline from single path USDG

    const quotes: VenueQuote[] = [
      {
        venueName: 'Uniswap v3 2-Hop Bridge via USDG',
        protocol: 'uniswap_v3',
        targetAddress: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
        amountIn,
        amountOut: baselineOut,
        gasEstimate: 210000n,
        priceImpactBps: 8,
        isTwoHop: true,
        bridgeToken: 'USDG',
        bridgeTokenAddress: USDG,
        leg1Out: 1000000000n,
        leg1Fee: 500,
        leg2Fee: 3000,
      },
      {
        venueName: 'Uniswap v3 2-Hop Bridge via WETH',
        protocol: 'uniswap_v3',
        targetAddress: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
        amountIn,
        amountOut: baselineOut,
        gasEstimate: 210000n,
        priceImpactBps: 8,
        isTwoHop: true,
        bridgeToken: 'WETH',
        bridgeTokenAddress: WETH,
        leg1Out: 300000000000000000n,
        leg1Fee: 3000,
        leg2Fee: 3000,
      },
    ];

    const result = router.optimizeTriangleRoute(
      NVDA,
      TSLA,
      amountIn,
      tradeAmountUSD,
      quotes,
      routerAddress,
      regime
    );

    assert.strictEqual(result.routeType, 'multi_hop_triangle');
    assert.strictEqual(result.baselineOut, baselineOut, 'Baseline must strictly match single-path best output (100.0%)');

    assert.strictEqual(result.isSplitBridge, true, 'Split bridge must be enabled for >= $500 trades with USDG+WETH bridges');
    assert.strictEqual(result.hops, 2);
    assert.ok(result.grossOut >= baselineOut, 'Gross split output must be at least baseline');
    assert.strictEqual(result.routeSteps.length, 4, 'Split bridge requires 4 route steps (USDG leg 1+2, WETH leg 1+2)');

    if (result.grossSavingsBps >= ECONOMIC_CONSTANTS.TRIGGER_FLOOR_BPS) {
      assert.ok(result.totalFee > 0n, 'Fee must trigger when surplus >= 2.5 bps');
      const grossSurplus = result.grossOut - result.baselineOut;
      const expectedFee = (grossSurplus * 2500n) / 10000n;
      assert.strictEqual(result.totalFee, expectedFee, 'Protocol fee must strictly equal 25% of gross surplus');
      assert.strictEqual(result.netUserOut, result.grossOut - result.totalFee, 'User receives 75% of surplus');
    } else {
      assert.strictEqual(result.totalFee, 0n, 'Fee must be 0 if surplus < 2.5 bps');
    }
  });

  test('Expands intermediate bridge hops to 3 for notional >= $1,500', () => {
    const router = new TriangleRouter();
    const amountIn = 10000000000000000000n; // 10 NVDA (~$1,530)
    const tradeAmountUSD = 1530; // >= $1,500 threshold

    const baselineOut = 5000000000000000000n;

    const quotes: VenueQuote[] = [
      {
        venueName: 'Uniswap v3 2-Hop Bridge via USDG',
        protocol: 'uniswap_v3',
        targetAddress: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
        amountIn,
        amountOut: baselineOut,
        gasEstimate: 210000n,
        priceImpactBps: 8,
        isTwoHop: true,
        bridgeToken: 'USDG',
        bridgeTokenAddress: USDG,
        leg1Out: 1530000000n,
        leg1Fee: 500,
        leg2Fee: 3000,
      },
      {
        venueName: 'Uniswap v3 2-Hop Bridge via WETH',
        protocol: 'uniswap_v3',
        targetAddress: CONTRACT_ADDRESSES.SWAP_ROUTER_02,
        amountIn,
        amountOut: baselineOut,
        gasEstimate: 210000n,
        priceImpactBps: 8,
        isTwoHop: true,
        bridgeToken: 'WETH',
        bridgeTokenAddress: WETH,
        leg1Out: 450000000000000000n,
        leg1Fee: 3000,
        leg2Fee: 3000,
      },
    ];

    const result = router.optimizeTriangleRoute(
      NVDA,
      TSLA,
      amountIn,
      tradeAmountUSD,
      quotes,
      routerAddress,
      regime
    );

    assert.strictEqual(result.isSplitBridge, true, 'Split bridge must be enabled for >= $1,500 trades');
    assert.strictEqual(result.hops, 3, 'Notional >= $1,500 must report 3 hops for intermediate split bridge');
    assert.ok(result.routeSplit.includes('v3/v4 Split'), 'Route split label must mention v3/v4 Split');
  });

  test('Serves GET /openapi.json and GET /v1/openapi.json with routeType and hops', async () => {
    const server = new SolverServer();
    const port = 3988;
    await server.start(port);

    try {
      const res = await fetch(`http://localhost:${port}/openapi.json`);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers.get('content-type'), 'application/json');

      const json = await res.json() as any;
      assert.strictEqual(json.openapi, '3.1.0');
      assert.strictEqual(json.info.version, '2.6.0');

      const quoteProps = json.components.schemas.QuoteResponse.properties;
      assert.ok(quoteProps.routeType, 'QuoteResponse schema must include routeType');
      assert.deepStrictEqual(quoteProps.routeType.enum, ['single_pool', 'single_pair_split', 'multi_hop_triangle']);
      assert.ok(quoteProps.hops, 'QuoteResponse schema must include hops');

      // Test /v1/openapi.json
      const v1Res = await fetch(`http://localhost:${port}/v1/openapi.json`);
      assert.strictEqual(v1Res.status, 200);
      const v1Json = await v1Res.json() as any;
      assert.strictEqual(v1Json.info.version, '2.6.0');
    } finally {
      await server.stop();
    }
  });
});
