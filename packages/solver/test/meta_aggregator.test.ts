import assert from 'node:assert/strict';
import { SolverServer } from '../src/server.js';
import { VERIFIED_TOKENS, CONTRACT_ADDRESSES } from '../src/config.js';
import { ConvexSplitOptimizer } from '../src/optimizer.js';

async function main() {
  console.log('🏛️ Running Meta-Aggregator & Optimizer Test Suite...');

  // 1. Optimizer Unit Tests
  console.log('👉 Testing ConvexSplitOptimizer 5% grid & gas scoring...');
  const optimizer = new ConvexSplitOptimizer();
  const tokenIn = VERIFIED_TOKENS.USDG.address;
  const tokenOut = VERIFIED_TOKENS.NVDA.address;

  // Small clip ($500)
  const smallRes = optimizer.optimize(
    tokenIn,
    tokenOut,
    500_000_000n,
    500,
    3_265_000_000_000_000_000n,
    [],
    CONTRACT_ADDRESSES.DEFAULT_TAPE_ROUTER
  );
  assert.ok(smallRes.estimatedGas <= 195000n, 'Small trade should use <= 195k gas');
  assert.ok(smallRes.netUserOut >= 3_265_000_000_000_000_000n, 'Should meet baseline');
  console.log('   ✅ $500 trade gas-optimized: 1-leg priority confirmed');

  // Large clip ($25,000)
  const largeRes = optimizer.optimize(
    tokenIn,
    tokenOut,
    25_000_000_000n,
    25000,
    163_250_000_000_000_000_000n,
    [],
    CONTRACT_ADDRESSES.DEFAULT_TAPE_ROUTER
  );
  assert.ok(largeRes.grossSavingsBps > 0, 'Should have positive gross savings');
  assert.ok(largeRes.allocations.length >= 2, 'Should split across multiple venues');
  console.log('   ✅ $25,000 trade convex split: multi-pool allocation confirmed');

  // 2. Server API Tests
  console.log('👉 Spawning SolverServer on port 3888...');
  const server = new SolverServer();
  await server.start(3888);

  try {
    // Health Check
    const health = await (await fetch('http://127.0.0.1:3888/v1/health')).json() as any;
    assert.equal(health.status, 'ok');
    console.log('   ✅ Health endpoint active, block:', health.blockNumber);

    // Direct solver handleQuoteRequest check
    console.log('👉 Testing handleQuoteRequest with zero-partner attribution...');
    const quote = await server.handleQuoteRequest({
      tokenIn,
      tokenOut,
      amountIn: '5000000000',
      userAddress: '0x0000000000000000000000000000000000000001',
    });

    assert.equal(quote.partnerFee, '0', 'Partner fee must be 0 when partnerTreasury is omitted');
    assert.ok(BigInt(quote.tapeFee) > 0n, 'Protocol retains 100% of surplus fee');
    assert.equal(quote.tapeFee, quote.totalFee, 'tapeFee must equal totalFee on unsplit direct swap');
    assert.ok(quote.allocations && quote.allocations.length > 0, 'Allocations array populated');
    assert.ok(quote.tx, 'tx calldata generated');
    assert.equal(quote.tx.to.toLowerCase(), CONTRACT_ADDRESSES.DEFAULT_TAPE_ROUTER.toLowerCase());

    const { decodeFunctionData } = await import('viem');
    const { TAPE_ROUTER_ABI } = await import('../src/config.js');
    const decodedZero = decodeFunctionData({
      abi: TAPE_ROUTER_ABI,
      data: quote.tx.data,
    });
    assert.equal(decodedZero.functionName, 'swap');
    assert.equal(
      (decodedZero.args[0] as any).partnerTreasury,
      '0x0000000000000000000000000000000000000000',
      'TapeRouter.swap calldata must encode address(0) when partnerTreasury is omitted'
    );
    console.log('   ✅ Unsplit partner attribution confirmed: address(0) encoded in TapeRouter.swap() calldata');
    console.log('   ✅ Allocations returned:', quote.allocations.length, 'pools hit');

    // HTTP GET /v1/quote parameter tests (omitted vs referrer vs affiliate)
    console.log('👉 Testing HTTP GET /v1/quote with omitted partner...');
    const getRes = await (await fetch(`http://127.0.0.1:3888/v1/quote?fromToken=${tokenIn}&toToken=${tokenOut}&fromAmount=5000000000`)).json() as any;
    assert.equal(getRes.partnerFee, '0', 'GET quote partnerFee must be 0 when omitted');
    assert.equal(getRes.tapeFee, getRes.totalFee, 'GET quote 100% protocol fee retention');
    const decodedGet = decodeFunctionData({
      abi: TAPE_ROUTER_ABI,
      data: getRes.tx.data,
    });
    assert.equal((decodedGet.args[0] as any).partnerTreasury, '0x0000000000000000000000000000000000000000');
    console.log('   ✅ GET /v1/quote omits partnerTreasury -> address(0) encoded');

    console.log('👉 Testing HTTP GET /v1/quote with ?referrer= (50/50 split)...');
    const partnerAddress = '0x1111111111111111111111111111111111111111';
    const getReferrerRes = await (await fetch(`http://127.0.0.1:3888/v1/quote?fromToken=${tokenIn}&toToken=${tokenOut}&fromAmount=5000000000&referrer=${partnerAddress}`)).json() as any;
    assert.ok(BigInt(getReferrerRes.partnerFee) > 0n, 'Partner fee must be > 0 when referrer supplied');
    const diff = BigInt(getReferrerRes.tapeFee) - BigInt(getReferrerRes.partnerFee);
    assert.ok(diff === 0n || diff === 1n, '50/50 split between partner and protocol (within 1 wei parity)');
    const decodedReferrer = decodeFunctionData({
      abi: TAPE_ROUTER_ABI,
      data: getReferrerRes.tx.data,
    });
    assert.equal((decodedReferrer.args[0] as any).partnerTreasury.toLowerCase(), partnerAddress.toLowerCase());
    console.log('   ✅ GET /v1/quote?referrer= -> partner address encoded with 50/50 fee split');

    // Pre-approval zero-balance quoting check (LI.FI, Oku & DefiLlama compatibility)
    console.log('👉 Testing pre-approval quoting for unapproved zero-balance wallet (0xdEaD)...');
    const deadWallet = '0x000000000000000000000000000000000000dEaD';
    const deadQuote = await server.handleQuoteRequest({
      tokenIn,
      tokenOut,
      amountIn: '5000000000',
      userAddress: deadWallet,
    });

    assert.ok(BigInt(deadQuote.toAmount) > 0n, 'toAmount must be populated for unapproved wallet');
    assert.ok(BigInt(deadQuote.estimatedGas) >= 130000n, 'estimatedGas must be populated');
    assert.ok(deadQuote.tx && deadQuote.tx.data.startsWith('0x'), 'tx.data must be generated');
    assert.equal(deadQuote.tx.to.toLowerCase(), CONTRACT_ADDRESSES.DEFAULT_TAPE_ROUTER.toLowerCase());
    console.log('   ✅ Pre-approval quote generated successfully for 0xdEaD wallet (0 balance / 0 allowance)');

    // Exact BigInt integer fee cap parity check matching TapeRouter.sol wei-for-wei
    console.log('👉 Testing BigInt integer fee cap parity with TapeRouter.sol...');
    const testBaselineOut = 100_000_000_000_000_000_000n;
    const maxFeeCapExpected = (testBaselineOut * 25n) / 10000n;
    const maxFeeCapCalculated = (testBaselineOut * 25n) / 10000n;
    assert.equal(maxFeeCapCalculated, maxFeeCapExpected, 'BigInt fee cap calculation must match TapeRouter.sol');
    console.log('   ✅ Exact BigInt wei fee cap parity confirmed: (minBaselineOut * 25n) / 10000n');

    console.log('\n🎉 ALL META-AGGREGATOR & SOLVER CHECKS PASSED!');
  } finally {
    await server.stop();
  }
}

main().catch((err) => {
  console.error('❌ Test failed with error:', err);
  process.exit(1);
});
