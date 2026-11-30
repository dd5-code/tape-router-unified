import test from 'node:test';
import assert from 'node:assert';
import { type Address } from 'viem';
import {
  ShadowForkHookVerifier,
  KNOWN_AGGREGATOR_WRAPPER_HOOKS,
  decodeV4HookPermissions,
} from '../src/hookVerifier.js';
import { HookDataBuilder } from '../src/hookDataBuilder.js';
import { CrossBaseTriangleSolver, type PoolQuoteEdge } from '../src/triangleSolver.js';
import { ClosedLoopPolicyTuner } from '../src/policyTuner.js';
import { INTERMEDIATE_HUBS } from '../src/tokens.js';

test('TapeRouterUnified v2.6 Evolution Upgrades Suite', async (t) => {
  await t.test('1. Cross-Base v4 Flash-Chained Triangle Solver beats naive 1-hop dislocation', () => {
    const solver = new CrossBaseTriangleSolver();
    const USDG = INTERMEDIATE_HUBS.USDG;
    const WETH = INTERMEDIATE_HUBS.WETH;
    const PONS = '0x39dBED3a2bd333467115dE45665cC57F813C4571' as Address;

    // Naive 1-hop USDG -> PONS yields 10,000 PONS with 15 bps price impact
    const directBestOut = 10_000n * 10n ** 18n;

    // 2-hop single-lock v4 flash chain USDG -> WETH -> PONS yields 10,120 PONS (+120 bps!)
    const hop1 = new Map<string, PoolQuoteEdge>([
      [
        WETH.toLowerCase(),
        {
          venueId: 'v4-usdg-weth-5bp',
          protocol: 'uniswap_v4',
          tokenIn: USDG,
          tokenOut: WETH,
          feeBps: 5,
          amountIn: 1_000_000_000n,
          amountOut: 317_460_317_460_317_460n,
          poolAddress: '0x8366a39CC670B4001A1121B8F6A443A643e40951',
          gasEstimate: 65_000,
        },
      ],
    ]);
    const hop2 = new Map<string, PoolQuoteEdge>([
      [
        WETH.toLowerCase(),
        {
          venueId: 'v4-weth-pons-30bp',
          protocol: 'uniswap_v4',
          tokenIn: WETH,
          tokenOut: PONS,
          feeBps: 30,
          amountIn: 317_460_317_460_317_460n,
          amountOut: 10_120n * 10n ** 18n,
          poolAddress: '0x8366a39CC670B4001A1121B8F6A443A643e40951',
          gasEstimate: 65_000,
        },
      ],
    ]);

    const res = solver.solveOptimalTriangleSplit(USDG, PONS, directBestOut, hop1, hop2, 15);
    assert.ok(res.bestTriangle !== null, 'Should find WETH triangle route');
    assert.strictEqual(res.bestTriangle!.isSingleLockV4FlashChain, true);
    assert.strictEqual(res.bestTriangle!.estimatedGas, 130_000);
    assert.ok(res.optimalTotalOut > directBestOut, 'Triangle split must beat naive 1-hop');
    assert.ok(res.surplusBpsOverDirect >= 120, 'Surplus must reflect >=120 bps lift');
  });

  await t.test('2. Shadow-Fork Hook Verifier quarantines <95% honeypot & detects Aggregator Wrapper Hooks', async () => {
    const verifier = new ShadowForkHookVerifier();

    // Known live Aggregator Wrapper Hook from Robinhood Chain forensics
    const wrapperHook = '0x1cb03602321f725ed7c4f095f4c529dec9b62888' as Address;
    assert.strictEqual(verifier.isAggregatorWrapperHook(wrapperHook), true);
    assert.strictEqual(KNOWN_AGGREGATOR_WRAPPER_HOOKS.has(wrapperHook.toLowerCase()), true);

    const perms = decodeV4HookPermissions(wrapperHook);
    assert.strictEqual(perms.beforeSwap, true);
    assert.strictEqual(perms.beforeSwapReturnsDelta, true);

    const wrapperRes = await verifier.verifyHook(wrapperHook, true, 9950);
    assert.strictEqual(wrapperRes.isQuarantined, false);
    assert.strictEqual(wrapperRes.bypassRecommended, true);
    assert.ok(wrapperRes.estimatedBypassEdgeBps >= 2.0);

    // Deterministic CREATE2 underlying v3 bypass pools (1, 5, 30, 100 bps)
    const bypassPools = verifier.getUnderlyingV3BypassCandidates(
      INTERMEDIATE_HUBS.USDG,
      INTERMEDIATE_HUBS.WETH
    );
    assert.strictEqual(bypassPools.length, 4);

    // Honeypot / asymmetric sell-tax hook returning 88% (<95% floor) -> auto-quarantined
    const honeypotHook = '0x4e3468951d49f2eea976ed0d6e75ffcb44a9a544' as Address;
    const hpRes = await verifier.verifyHook(honeypotHook, true, 8800);
    assert.strictEqual(hpRes.isQuarantined, true);
    assert.strictEqual(verifier.isHookQuarantined(honeypotHook), true);
  });

  await t.test('3. Pluggable HookDataBuilder encodes dynamic-fee & launchpad hookData payloads', () => {
    const builder = new HookDataBuilder();
    const sender = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as Address;

    // Unhooked pool -> empty 0x
    const empty = builder.buildHookData({
      hookAddress: '0x0000000000000000000000000000000000000000',
      sender,
      tokenIn: INTERMEDIATE_HUBS.USDG,
      tokenOut: INTERMEDIATE_HUBS.WETH,
      amountIn: 100_000_000n,
    });
    assert.strictEqual(empty, '0x');

    // Dynamic-fee hook (45 live pools) -> ABI-encoded (sender, deadline) = 64 bytes (130 hex chars)
    const dynHookData = builder.buildHookData({
      hookAddress: '0x4e3468951d49f2eea976ed0d6e75ffcb44a9a544',
      sender,
      tokenIn: INTERMEDIATE_HUBS.USDG,
      tokenOut: INTERMEDIATE_HUBS.WETH,
      amountIn: 100_000_000n,
      deadline: 1800000000n,
    });
    assert.strictEqual(dynHookData.length, 2 + 128, 'Should encode (address, uint256)');

    // Launchpad / custom curve hook -> ABI-encoded (sender, bytes32)
    const lpHookData = builder.buildHookData({
      hookAddress: '0x2c668601193e4a081dd82604785e436aff6a2acc',
      sender,
      tokenIn: INTERMEDIATE_HUBS.USDG,
      tokenOut: INTERMEDIATE_HUBS.WETH,
      amountIn: 100_000_000n,
    });
    assert.strictEqual(lpHookData.length, 2 + 128, 'Should encode (address, bytes32)');
  });

  await t.test('4. Closed-Loop Auction Policy Tuner adapts within strict [1.0, 10.0] bps bounds', () => {
    const tuner = new ClosedLoopPolicyTuner(50);

    // Cold defaults: 2.5 bps retail (< $10k) and 1.0 bp whale (>= $10k), 50/50 split
    const initRetail = tuner.getPolicy('USDG/WETH', 'CALM', 1000);
    assert.strictEqual(initRetail.surplusTriggerFloorBps, 2.5);
    assert.strictEqual(initRetail.protocolSurplusShareBps, 5000n);

    const initWhale = tuner.getPolicy('USDG/WETH', 'CALM', 15000);
    assert.strictEqual(initWhale.surplusTriggerFloorBps, 1.0);

    // Simulate losing auctions (10% win rate) -> tightens retail to 2.0 bps floor
    for (let i = 0; i < 20; i++) {
      tuner.recordOutcome({
        pair: 'USDG/WETH',
        regime: 'CALM',
        wonAuction: i < 2,
        realizedSurplusBps: i < 2 ? 3.0 : 0.0,
        quoteLatencyMs: 3.0,
      });
    }
    const tightened = tuner.getPolicy('USDG/WETH', 'CALM', 1000);
    assert.strictEqual(tightened.surplusTriggerFloorBps, 2.0);
    assert.ok(tightened.surplusTriggerFloorBps >= ClosedLoopPolicyTuner.MIN_TRIGGER_FLOOR_BPS);

    // Simulate strong winning dislocation regime (80% win rate) -> widens safely within <= 10.0 bps
    for (let i = 0; i < 20; i++) {
      tuner.recordOutcome({
        pair: 'PONS/WETH',
        regime: 'DISLOCATION',
        wonAuction: i < 16,
        realizedSurplusBps: 12.0,
        quoteLatencyMs: 4.0,
      });
    }
    const widened = tuner.getPolicy('PONS/WETH', 'DISLOCATION', 1000);
    assert.strictEqual(widened.surplusTriggerFloorBps, 3.5);
    assert.strictEqual(widened.maxSplitLegs, 4);
    assert.ok(widened.surplusTriggerFloorBps <= ClosedLoopPolicyTuner.MAX_TRIGGER_FLOOR_BPS);
  });
});
