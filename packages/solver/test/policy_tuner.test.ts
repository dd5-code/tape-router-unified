import test from 'node:test';
import assert from 'node:assert';
import { ClosedLoopPolicyTuner, PRICING_POLICY } from '../src/policyTuner.js';
import { ECONOMIC_CONSTANTS } from '../src/types.js';

test('Tape Finance v2.7 Pricing Policy Single Source of Truth Suite', async (t) => {
  const tuner = new ClosedLoopPolicyTuner(100);

  await t.test('0. Single Source of Truth invariants (50/50 split, 1.0/2.5 bps tiers, 1.5 bps shading)', () => {
    assert.strictEqual(PRICING_POLICY.PROTOCOL_SURPLUS_SHARE_BPS, 5000n);
    assert.strictEqual(PRICING_POLICY.USER_SURPLUS_SHARE_BPS, 5000n);
    assert.strictEqual(ECONOMIC_CONSTANTS.SURPLUS_SHARE_BPS, 5000n);
    assert.strictEqual(PRICING_POLICY.WHALE_NOTIONAL_THRESHOLD_USD, 10_000);
    assert.strictEqual(PRICING_POLICY.WHALE_TRIGGER_FLOOR_BPS, 1.0);
    assert.strictEqual(PRICING_POLICY.RETAIL_TRIGGER_FLOOR_BPS, 2.5);
    assert.strictEqual(PRICING_POLICY.UNCONTESTED_EDGE_THRESHOLD_BPS, 3.0);
    assert.strictEqual(PRICING_POLICY.QUOTE_SHADING_BPS, 1.5);
  });

  await t.test('1. Retail (<$10k) >= 2.5 bps surplus + uncontested edge > 3.0 bps -> 1.5 bps shading + 50/50 split', () => {
    // $1,500 USDG -> NVDA (~10 NVDA = 10e18), bestOut beats runnerUpOut by 10 bps (> 3.0 bps)
    const runnerUpOut = 10_0000_0000_0000_0000_000n; // 10.0000 NVDA
    const bestOut = 10_0100_0000_0000_0000_000n;     // 10.0100 NVDA (+10 bps over runner-up)
    const dustFloorUnits = 71_428_571_428_571n;      // ~$0.01 NVDA

    const d = tuner.evaluateQuotePricing({
      pair: 'USDG/NVDA',
      usdNotional: 1_500,
      bestOut,
      runnerUpOut,
      baselineOut: runnerUpOut,
      dustFloorUnits,
    });

    assert.strictEqual(d.surplusTriggerFloorBps, 2.5);
    assert.strictEqual(d.shadingApplied, true);
    assert.strictEqual(d.quoteShadingBps, 1.5);
    assert.ok(d.shadedQuotedOut > runnerUpOut, 'shadedQuotedOut must strictly beat runnerUpOut');
    assert.strictEqual(d.surplusFeeTriggered, true);
    assert.strictEqual(d.dustWaived, false);
    assert.strictEqual(d.protocolFeeUnits + d.userRebateUnits, d.positiveSurplusUnits);
    assert.strictEqual(d.protocolFeeUnits, d.positiveSurplusUnits / 2n, 'Must split exact 50/50');
  });

  await t.test('2. Retail (<$10k) 1.0-2.4 bps surplus -> < 2.5 bps floor waives fee (0% fee, 100% user)', () => {
    const baselineOut = 1_0000_0000_0000_0000_000n; // 1.0 WETH
    // Uncontested edge = 3.5 bps (> 3.0 bps -> 1.5 bps shading), remaining surplus = 2.0 bps (< 2.5 bps retail floor!)
    const bestOut = 1_0003_5000_0000_0000_000n;
    const dustFloorUnits = 3_174_603_174_603n;

    const d = tuner.evaluateQuotePricing({
      pair: 'USDG/WETH',
      usdNotional: 2_000,
      bestOut,
      runnerUpOut: baselineOut,
      baselineOut,
      dustFloorUnits,
    });

    assert.strictEqual(d.surplusTriggerFloorBps, 2.5);
    assert.strictEqual(d.shadingApplied, true, '1.5 bps shading applies since edge > 3.0 bps');
    assert.strictEqual(d.surplusFeeTriggered, false, '2.0 bps remaining surplus < 2.5 bps retail floor');
    assert.strictEqual(d.protocolFeeUnits, 0n, 'Protocol surplus fee must be 0');
    assert.strictEqual(d.userRebateUnits, d.positiveSurplusUnits, '100% of remaining surplus goes to user');
  });

  await t.test('3. Whale (>=$10k) at 1.2 bps surplus -> 1.0 bp whale floor triggers + exact 50% protocol fee', () => {
    const baselineOut = 5_0000_0000_0000_0000_000n; // 5.0 WETH (~$15,750)
    const bestOut = 5_0006_0000_0000_0000_000n;     // +1.2 bps surplus
    const dustFloorUnits = 3_174_603_174_603n;

    const d = tuner.evaluateQuotePricing({
      pair: 'USDG/WETH',
      usdNotional: 15_000,
      bestOut,
      runnerUpOut: baselineOut, // 1.2 bps <= 3.0 bps -> no shading
      baselineOut,
      dustFloorUnits,
    });

    assert.strictEqual(d.surplusTriggerFloorBps, 1.0, 'Whale floor must be 1.0 bp');
    assert.strictEqual(d.shadingApplied, false, 'Contested <= 3.0 bps must apply 0 bps shading');
    assert.strictEqual(d.surplusFeeTriggered, true, '1.2 bps >= 1.0 bp whale floor must trigger');
    assert.strictEqual(d.dustWaived, false);
    assert.strictEqual(d.protocolFeeUnits, d.positiveSurplusUnits / 2n, 'Must sweep exact 50% to treasury');
  });

  await t.test('4. Contested auction (edgeBps <= 3.0) -> 0 bps quote shading, 50/50 split on >= 2.5 bps surplus', () => {
    const runnerUpOut = 1_0000_0000_0000_0000_000n;
    const bestOut = 1_0002_8000_0000_0000_000n; // +2.8 bps (<= 3.0 bps contested, >= 2.5 bps retail floor)
    const dustFloorUnits = 3_174_603_174_603n;

    const d = tuner.evaluateQuotePricing({
      pair: 'USDG/WETH',
      usdNotional: 3_000,
      bestOut,
      runnerUpOut,
      baselineOut: runnerUpOut,
      dustFloorUnits,
    });

    assert.strictEqual(d.shadingApplied, false, 'Must apply 0 bps quote shading when edgeBps <= 3.0');
    assert.strictEqual(d.quoteShadingBps, 0);
    assert.strictEqual(d.shadedQuotedOut, bestOut);
    assert.strictEqual(d.surplusFeeTriggered, true);
    assert.strictEqual(d.protocolFeeUnits, d.positiveSurplusUnits / 2n);
  });

  await t.test('5. Sub-dust trade (raw 50% fee <= $0.01 dust floor) -> dust waived, 0 protocol fee, 100% user', () => {
    // $65 USDG -> WETH (~0.02063 WETH), +3.0 bps surplus -> gross ~$0.0195, raw 50% fee ~$0.00975 <= $0.01!
    const baselineOut = 20_634_920_634_920_634n;
    const bestOut = baselineOut + (baselineOut * 30n) / 100_000n; // +3.0 bps
    const dustFloorUnits = 3_174_603_174_603n; // ~$0.01 WETH

    const d = tuner.evaluateQuotePricing({
      pair: 'USDG/WETH',
      usdNotional: 65,
      bestOut,
      runnerUpOut: baselineOut,
      baselineOut,
      dustFloorUnits,
    });

    assert.strictEqual(d.surplusFeeTriggered, true);
    assert.strictEqual(d.dustWaived, true, 'Raw 50% fee <= $0.01 must be dust-waived');
    assert.strictEqual(d.protocolFeeUnits, 0n);
    assert.strictEqual(d.userRebateUnits, d.positiveSurplusUnits);
  });
});
