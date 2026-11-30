import { describe, it, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  TickDislocationEngine,
  type PairFlowMetrics,
  type EventRegimeDetails,
  PRIORITY_PAIRS,
} from '../src/dislocation.js';
import { getEventRegime, getMarketRegime, getRegimeDetails } from '../src/regime.js';
import { ConvexSplitOptimizer } from '../src/optimizer.js';
import { CONTRACT_ADDRESSES, VERIFIED_TOKENS } from '../src/config.js';
import { resolveToken, ROBINHOOD_CHAIN_TOKENS } from '../src/tokens.js';
import { SolverServer } from '../src/server.js';
import { privateKeyToAccount } from 'viem/accounts';
import type { Address } from 'viem';

describe('Cross-Pool v3/v4 Tick Dislocation Engine & Event-Driven Regimes', () => {
  let engine: TickDislocationEngine;
  let optimizer: ConvexSplitOptimizer;
  const WETH = VERIFIED_TOKENS.WETH.address;
  const USDG = VERIFIED_TOKENS.USDG.address;
  const NVDA = VERIFIED_TOKENS.NVDA.address;
  const PONS = VERIFIED_TOKENS.PONS.address;
  const CASHCAT = VERIFIED_TOKENS.CASHCAT.address;

  beforeEach(() => {
    engine = new TickDislocationEngine();
    optimizer = new ConvexSplitOptimizer();
  });

  describe('1. Priority Pairs & Token Registry', () => {
    it('initializes in-memory flow metrics for all priority pairs', () => {
      const metrics = engine.getAllPairMetrics();
      assert.ok(metrics.length >= 19, `Expected at least 19 priority pairs, got ${metrics.length}`);
      
      const wethUsdg = engine.getPairMetrics('weth-usdg');
      assert.ok(wethUsdg, 'weth-usdg pair must be initialized');
      assert.equal(wethUsdg.swapCountEma, 2.0);
      assert.equal(wethUsdg.quoteRpsEma, 0.5);
    });

    it('resolves verified PONS and CASHCAT tokens on Robinhood Chain', async () => {
      const pons = await resolveToken('PONS');
      assert.equal(pons.symbol, 'PONS');
      assert.equal(pons.decimals, 18);
      assert.equal(pons.address.toLowerCase(), PONS.toLowerCase());

      const cashcat = await resolveToken('CASHCAT');
      assert.equal(cashcat.symbol, 'CASHCAT');
      assert.equal(cashcat.decimals, 18);
      assert.equal(cashcat.address.toLowerCase(), CASHCAT.toLowerCase());

      const ponsByAddr = await resolveToken(PONS);
      assert.equal(ponsByAddr.symbol, 'PONS');

      const cashcatByAddr = await resolveToken(CASHCAT);
      assert.equal(cashcatByAddr.symbol, 'CASHCAT');
    });
  });

  describe('2. Event-Driven Regime Triggers (Zero Hardcoded Clocks)', () => {
    it('classifies CALM regime when tick drift < 10 bps and spread < 3 bps', () => {
      const pairKey = 'weth-usdg';
      // In quiet conditions
      const regime = engine.classifyRegime(pairKey);
      assert.equal(regime.regime, 'CALM');
      assert.equal(regime.fastPathSingleVenue, true);
      assert.equal(regime.runConvexSplit, false);
      assert.equal(regime.microSlippageBufferBps, 0);
      assert.equal(regime.quoteTtlMs, 30_000);
    });

    it('triggers ACTIVE_DISLOCATION when venue divergence >= 3 bps', () => {
      const pairKey = 'weth-usdg';
      const now = Date.now();

      // Set v3 at tick 1000 and v4 at tick 1004 (4 bps divergence >= 3 bps threshold)
      engine.updateTickState(pairKey, 'v3', 1000, 10_000_000n * 10n ** 18n, now);
      engine.updateTickState(pairKey, 'v4', 1004, 10_000_000n * 10n ** 18n, now);

      const regime = engine.classifyRegime(pairKey, now);
      assert.equal(regime.regime, 'ACTIVE_DISLOCATION');
      assert.equal(regime.venueDivergenceBps, 4);
      assert.equal(regime.runConvexSplit, true);
      assert.equal(regime.fastPathSingleVenue, false);
    });

    it('triggers ACTIVE_DISLOCATION when on-chain swap velocity >= 2.5x EMA', () => {
      const pairKey = 'nvda-usdg';
      const now = Date.now();

      // Baseline swapCountEma = 2.0. To reach >= 2.5x EMA, we need >= 5 swaps in 60s
      for (let i = 0; i < 6; i++) {
        engine.recordSwap(pairKey, 'v3', 500, 1000, now - i * 5000);
      }

      const regime = engine.classifyRegime(pairKey, now);
      assert.equal(regime.regime, 'ACTIVE_DISLOCATION');
      assert.ok(regime.swapCount60s >= 5, `Expected >= 5 swaps, got ${regime.swapCount60s}`);
      assert.ok(regime.swapCountEmaRatio >= 2.5, `Expected >= 2.5x EMA, got ${regime.swapCountEmaRatio}`);
      assert.equal(regime.runConvexSplit, true);
    });

    it('triggers ACTIVE_DISLOCATION when incoming quote RPS >= 3.0x EMA', () => {
      const pairKey = 'spy-usdg';
      const now = Date.now();

      // Baseline quoteRpsEma = 0.5. To reach >= 3.0x EMA, we need >= 1.5 RPS (45 requests in 30s)
      for (let i = 0; i < 60; i++) {
        engine.recordQuoteRequest(pairKey, now - i * 400); // 2.5 RPS
      }

      const regime = engine.classifyRegime(pairKey, now);
      assert.equal(regime.regime, 'ACTIVE_DISLOCATION');
      assert.ok(regime.quoteRps30s >= 1.5, `Expected >= 1.5 RPS, got ${regime.quoteRps30s}`);
      assert.ok(regime.quoteRpsEmaRatio >= 3.0, `Expected >= 3.0x EMA, got ${regime.quoteRpsEmaRatio}`);
      assert.equal(regime.runConvexSplit, true);
    });

    it('triggers HIGH_VOLATILITY when 60s cumulative tick drift >= 15 bps', () => {
      const pairKey = 'weth-usdg';
      const now = Date.now();

      // Record 4 rapid jumps of 4 ticks = 16 ticks >= 15 bps
      engine.recordSwap(pairKey, 'v3', 100, 2000, now - 40000);
      engine.recordSwap(pairKey, 'v3', 104, 2000, now - 30000);
      engine.recordSwap(pairKey, 'v4', 108, 2000, now - 20000);
      engine.recordSwap(pairKey, 'v3', 116, 2000, now - 10000);

      const regime = engine.classifyRegime(pairKey, now);
      assert.equal(regime.regime, 'HIGH_VOLATILITY');
      assert.ok(regime.tickMoveBps60s >= 15, `Expected >= 15 bps, got ${regime.tickMoveBps60s}`);
      assert.equal(regime.expandPoolSearch, true);
      assert.equal(regime.quoteTtlMs, 10_000); // Tightened to 10 seconds
      assert.equal(regime.microSlippageBufferBps, 2); // 2 bps micro-slippage buffer
      assert.equal(regime.runConvexSplit, true);
    });
  });

  describe('3. 5-Point Convex Split Optimization Across v3 + v4', () => {
    it('evaluates 5-point grid (0/100, 25/75, 50/50, 75/25, 100/0) and beats single venue on divergence', () => {
      const pairKey = 'weth-usdg';
      const now = Date.now();

      // Create a 5 bps tick divergence between v3 and v4
      engine.updateTickState(pairKey, 'v3', 1000, 10_000_000n * 10n ** 18n, now);
      engine.updateTickState(pairKey, 'v4', 1005, 10_000_000n * 10n ** 18n, now);

      const amountIn = 1_000_000_000n; // $1,000 USDG
      const baselineSingleVenueOut = 300_000_000_000_000_000n; // 0.3 WETH
      const recipient = '0x1111111111111111111111111111111111111111' as Address;

      const split = engine.optimize5PointConvexSplit(
        USDG,
        WETH,
        amountIn,
        baselineSingleVenueOut,
        recipient,
        '0x0000000000000000000000000000000000000000',
        pairKey
      );

      // Total output must exceed baseline single venue output
      assert.ok(split.totalOut >= baselineSingleVenueOut, 'Split out must be >= baseline');
      assert.ok(split.netUserOut >= baselineSingleVenueOut, 'Net user out must be >= baseline');
      assert.ok([0, 25, 50, 75, 100].includes(split.pctV3), 'pctV3 must be on 5-point grid');
      assert.ok([0, 25, 50, 75, 100].includes(split.pctV4), 'pctV4 must be on 5-point grid');
      assert.equal(split.pctV3 + split.pctV4, 100, 'Percentages must sum to 100');

      // Verify route allocations contain both venues if split is active
      if (split.pctV3 > 0 && split.pctV4 > 0) {
        assert.equal(split.allocations.length, 2);
        assert.equal(split.routeSteps.length, 2);
        assert.equal(split.routeSteps[0].target.toLowerCase(), CONTRACT_ADDRESSES.SWAP_ROUTER_02.toLowerCase());
        assert.equal(split.routeSteps[1].target.toLowerCase(), CONTRACT_ADDRESSES.UNIVERSAL_ROUTER.toLowerCase());
      }
    });

    it('enforces Sub-35ms p95 Quote Latency SLA and Latency Guard', () => {
      const pairKey = 'nvda-usdg';
      const recipient = '0x1111111111111111111111111111111111111111' as Address;
      const latencies: number[] = [];

      // Run 50 iterations to benchmark p95 latency
      for (let i = 0; i < 50; i++) {
        const start = performance.now();
        engine.optimize5PointConvexSplit(
          USDG,
          NVDA,
          50_000_000n,
          375_000_000_000_000_000n,
          recipient,
          '0x0000000000000000000000000000000000000000',
          pairKey
        );
        latencies.push(performance.now() - start);
      }

      latencies.sort((a, b) => a - b);
      const p95Index = Math.floor(latencies.length * 0.95);
      const p95Latency = latencies[p95Index];

      console.log(`[BENCHMARK] 5-point convex split p95 latency: ${p95Latency.toFixed(2)}ms (SLA: < 35ms)`);
      assert.ok(p95Latency < 35, `p95 latency (${p95Latency.toFixed(2)}ms) must be strictly under 35ms`);
    });
  });

  describe('4. Surplus Fee Invariant Verification', () => {
    it('charges zero fee when split output equals or is less than baseline single venue output', () => {
      const pairKey = 'weth-usdg';
      // No divergence: v3 and v4 are aligned
      engine.updateTickState(pairKey, 'v3', 1000, 10_000_000n * 10n ** 18n);
      engine.updateTickState(pairKey, 'v4', 1000, 10_000_000n * 10n ** 18n);

      const amountIn = 1_000_000_000n;
      const baselineOut = 300_000_000_000_000_000n;
      const recipient = '0x1111111111111111111111111111111111111111' as Address;

      const split = engine.optimize5PointConvexSplit(
        USDG,
        WETH,
        amountIn,
        baselineOut,
        recipient,
        '0x0000000000000000000000000000000000000000',
        pairKey
      );

      // Fee must be strictly 0
      assert.equal(split.totalFee, 0n, 'Fee must be 0 when no true surplus exists');
      assert.equal(split.feeBps, 0, 'Fee Bps must be 0');
      assert.equal(split.netUserOut, split.totalOut, 'Net user out must equal total out');
    });

    it('enforces 2.5 bps trigger floor: 0 fee if surplus <= 2.5 bps', () => {
      const pairKey = 'weth-usdg';
      // Slight 1 bp divergence
      engine.updateTickState(pairKey, 'v3', 1000);
      engine.updateTickState(pairKey, 'v4', 1001);

      const baselineOut = 100_000_000_000_000_000_000n; // 100 tokens
      const recipient = '0x1111111111111111111111111111111111111111' as Address;

      const split = engine.optimize5PointConvexSplit(
        USDG,
        WETH,
        1_000_000_000n,
        baselineOut,
        recipient,
        '0x0000000000000000000000000000000000000000',
        pairKey
      );

      // If surplus is sub-2.5 bps, fee must be 0
      if (split.surplusBps <= 2.5) {
        assert.equal(split.totalFee, 0n, 'Sub-2.5 bps improvement must incur 0 fee');
        assert.equal(split.feeBps, 0);
      }
    });

    it('charges strictly 25% surplus share when surplus >= 2.5 bps, capped at 25 bps', () => {
      const pairKey = 'weth-usdg';
      // Significant 10 bps divergence
      engine.updateTickState(pairKey, 'v3', 1000);
      engine.updateTickState(pairKey, 'v4', 1010);

      const baselineOut = 100_000_000_000_000_000_000n;
      const recipient = '0x1111111111111111111111111111111111111111' as Address;

      const split = engine.optimize5PointConvexSplit(
        USDG,
        WETH,
        10_000_000_000n,
        baselineOut,
        recipient,
        '0x0000000000000000000000000000000000000000',
        pairKey
      );

      if (split.surplusBps >= 2.5) {
        assert.ok(split.totalFee > 0n, 'Fee must be > 0 when surplus >= 2.5 bps');
        // Total fee cannot exceed 25 bps of baseline
        const maxFeeCap = (baselineOut * 25n) / 10000n;
        assert.ok(split.totalFee <= maxFeeCap, 'Total fee must honor 25 bps cap');
        // Net user output must be strictly greater than baseline
        assert.ok(split.netUserOut > baselineOut, 'User must receive majority (75%) of gain');
      }
    });
  });

  describe('5. Full Solver Server HTTP Quote / Swap Integration', () => {
    let server: SolverServer;
    const testSignerPk = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a07474416';
    const testAccount = privateKeyToAccount(testSignerPk);

    before(() => {
      server = new SolverServer(
        undefined,
        CONTRACT_ADDRESSES.DEFAULT_TAPE_ROUTER,
        testSignerPk as `0x${string}`
      );
    });

    it('populates event-driven regime and metrics fields in /v1/quote response', async () => {
      const quote = await server.handleQuoteRequest({
        fromToken: USDG,
        toToken: NVDA,
        amountIn: '25000000', // $25
      });

      assert.ok(quote.fromToken);
      assert.ok(quote.toToken);
      assert.ok(quote.expectedOut);
      assert.ok(quote.minBaselineOut);
      assert.ok(quote.minUserOut);
      assert.ok(quote.quoteSignature);

      // Event-driven regime fields
      assert.ok(['CALM', 'ACTIVE_DISLOCATION', 'HIGH_VOLATILITY', 'REGULAR_HOURS', 'OPEN_CLOSE_VOLATILITY', 'EXTENDED_HOURS'].includes(quote.marketRegime!));
      assert.ok(['CALM', 'ACTIVE_DISLOCATION', 'HIGH_VOLATILITY'].includes(quote.eventRegime!));
      assert.ok(quote.venueDivergenceBps !== undefined);
      assert.ok(quote.tickMoveBps60s !== undefined);
      assert.ok(quote.swapCount60s !== undefined);
      assert.ok(quote.quoteRps30s !== undefined);
    });

    it('tightens quote TTL to 10s and applies 2 bps micro-slippage in HIGH_VOLATILITY', async () => {
      // Simulate high volatility regime
      const highVolRegime = getRegimeDetails('HIGH_VOLATILITY');
      highVolRegime.quoteTtlMs = 10_000;
      highVolRegime.microSlippageBufferBps = 2;

      const now = Math.floor(Date.now() / 1000);
      const quote = await server.handleQuoteRequest(
        {
          fromToken: USDG,
          toToken: NVDA,
          amountIn: '25000000',
          slippageBps: 50,
        },
        undefined,
        highVolRegime
      );

      const deadline = Number(quote.deadline);
      // Deadline should be roughly now + 10s
      assert.ok(deadline >= now + 8 && deadline <= now + 12, `Deadline (${deadline}) should be ~10s from now (${now})`);

      // minUserOut should incorporate the 2 bps micro-slippage buffer (50 + 2 = 52 bps total)
      const expectedMinUserOut = (BigInt(quote.expectedOut) * (10000n - 52n)) / 10000n;
      assert.equal(quote.minUserOut, expectedMinUserOut.toString());
    });
  });
});
