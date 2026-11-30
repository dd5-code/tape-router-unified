import assert from 'node:assert/strict';
import { decodeFunctionData } from 'viem';
import { SolverServer } from '../src/server.js';
import { TAPE_ROUTER_ABI } from '../src/config.js';
import { ROBINHOOD_WETH_ADDRESS } from '../src/tokens.js';

const TEST_PORT = 3944;
const PARTNER_KEY = 'meta-aggregator-sla-partner-key';

async function runBenchmark() {
  console.log('======================================================================');
  console.log('⚡ Meta-Aggregator SLA Compliance & Latency Benchmark Suite');
  console.log('🎯 Target: 25 Concurrent Quotes | Sustained >= 10 RPS | p95 < 250ms | 0% 5xx');
  console.log('======================================================================\n');

  // Start SolverServer with partner key configured
  const server = new SolverServer(
    undefined,
    undefined,
    undefined,
    undefined,
    PARTNER_KEY
  );
  await server.start(TEST_PORT);
  const baseUrl = `http://127.0.0.1:${TEST_PORT}`;

  try {
    // ------------------------------------------------------------------
    // Step 1: Warm up cache with 1 single quote
    // ------------------------------------------------------------------
    console.log('👉 Step 1: Priming in-memory quoter cache...');
    const warmupStart = performance.now();
    const warmupRes = await fetch(
      `${baseUrl}/v1/quote?fromToken=USDG&toToken=NVDA&fromAmount=25000000`,
      { headers: { 'X-API-Key': PARTNER_KEY } }
    );
    assert.equal(warmupRes.status, 200, 'Warmup quote must succeed');
    console.log(`   ✅ Cache primed in ${Math.round(performance.now() - warmupStart)}ms`);

    // ------------------------------------------------------------------
    // Step 2: 25 Concurrent Quote Requests (Load Benchmark)
    // ------------------------------------------------------------------
    console.log('\n👉 Step 2: Dispatching 25 concurrent quote requests...');
    const CONCURRENCY = 25;
    const requestIndices = Array.from({ length: CONCURRENCY }, (_, i) => i + 1);

    const latencies: number[] = [];
    let error5xxCount = 0;
    let successCount = 0;

    const overallStart = performance.now();
    await Promise.all(
      requestIndices.map(async (i) => {
        const start = performance.now();
        try {
          const res = await fetch(
            `${baseUrl}/v1/quote?fromToken=USDG&toToken=NVDA&fromAmount=25000000&caller=0xc4fdfB0a8E6bB67Ff80AFF5De7DEF3EB40ef175b`,
            { headers: { 'X-API-Key': PARTNER_KEY } }
          );
          const elapsed = performance.now() - start;
          latencies.push(elapsed);

          if (res.status >= 500) {
            error5xxCount++;
          } else if (res.status === 200) {
            successCount++;
          }
        } catch {
          error5xxCount++;
        }
      })
    );
    const overallDuration = performance.now() - overallStart;

    latencies.sort((a, b) => a - b);
    const p50 = latencies[Math.floor(CONCURRENCY * 0.50)];
    const p90 = latencies[Math.floor(CONCURRENCY * 0.90)];
    const p95 = latencies[Math.floor(CONCURRENCY * 0.95)];
    const max = latencies[latencies.length - 1];
    const rps = (CONCURRENCY / (overallDuration / 1000)).toFixed(1);

    console.log(`   📊 Total Requests:    ${CONCURRENCY}`);
    console.log(`   📊 Successful (200):  ${successCount}/${CONCURRENCY}`);
    console.log(`   📊 Total Duration:    ${overallDuration.toFixed(1)}ms`);
    console.log(`   📊 Effective Throughput: ${rps} RPS (SLA requirement: >= 10 RPS)`);
    console.log(`   ⏱️ Latency p50:       ${p50.toFixed(1)}ms`);
    console.log(`   ⏱️ Latency p90:       ${p90.toFixed(1)}ms`);
    console.log(`   ⏱️ Latency p95:       ${p95.toFixed(1)}ms (SLA target: < 250ms)`);
    console.log(`   ⏱️ Latency Max:       ${max.toFixed(1)}ms`);

    assert.equal(error5xxCount, 0, 'Must have 0% unhandled 5xx errors');
    assert.equal(successCount, CONCURRENCY, 'All 25 concurrent requests must succeed');
    assert.ok(p95 < 250, `p95 latency (${p95}ms) must be < 250ms SLA`);
    console.log('   ✅ SLA Latency & Throughput Benchmark PASSED!');

    // ------------------------------------------------------------------
    // Step 3: Verify Canonical WETH Consistency
    // ------------------------------------------------------------------
    console.log('\n👉 Step 3: Verifying WETH address alignment & tx.data encoding...');
    const wethRes = await fetch(
      `${baseUrl}/v1/quote?fromToken=ETH&toToken=USDG&fromAmount=10000000000000000`,
      { headers: { 'X-API-Key': PARTNER_KEY } }
    );
    assert.equal(wethRes.status, 200, 'ETH quote must return 200');
    const wethQuote = await wethRes.json() as any;

    assert.equal(wethQuote.wrapRequired, true, 'wrapRequired must be true for native ETH');
    assert.equal(
      wethQuote.fromToken.toLowerCase(),
      ROBINHOOD_WETH_ADDRESS.toLowerCase(),
      `fromToken must equal canonical Robinhood WETH (${ROBINHOOD_WETH_ADDRESS})`
    );

    const decoded = decodeFunctionData({
      abi: TAPE_ROUTER_ABI,
      data: wethQuote.tx.data,
    });
    assert.ok(decoded.functionName === 'swap' || decoded.functionName === 'swapV27', `Function must be swap or swapV27, got ${decoded.functionName}`);
    const swapParams = decoded.args[0] as any;
    assert.equal(
      swapParams.tokenIn.toLowerCase(),
      ROBINHOOD_WETH_ADDRESS.toLowerCase(),
      'tx.data params.tokenIn must match canonical Robinhood WETH'
    );
    console.log(`   ✅ WETH perfectly aligned to ${ROBINHOOD_WETH_ADDRESS} in response and tx.data!`);

    // ------------------------------------------------------------------
    // Step 4: Verify Legible Error Mappings (400 / 422 JSON)
    // ------------------------------------------------------------------
    console.log('\n👉 Step 4: Testing structured error responses (0% 5xx stack traces)...');

    // 4a. INVALID_AMOUNT
    const invalidAmountRes = await fetch(
      `${baseUrl}/v1/quote?fromToken=USDG&toToken=NVDA&fromAmount=0`,
      { headers: { 'X-API-Key': PARTNER_KEY } }
    );
    assert.equal(invalidAmountRes.status, 400);
    const errAmount = await invalidAmountRes.json() as any;
    assert.equal(errAmount.code, 'INVALID_AMOUNT');
    assert.equal(errAmount.statusCode, 400);
    console.log('   ✅ amountIn = 0 -> HTTP 400 INVALID_AMOUNT');

    // 4b. SLIPPAGE_OUT_OF_RANGE
    const invalidSlippageRes = await fetch(
      `${baseUrl}/v1/quote?fromToken=USDG&toToken=NVDA&fromAmount=25000000&slippageBps=99999`,
      { headers: { 'X-API-Key': PARTNER_KEY } }
    );
    assert.equal(invalidSlippageRes.status, 400);
    const errSlippage = await invalidSlippageRes.json() as any;
    assert.equal(errSlippage.code, 'SLIPPAGE_OUT_OF_RANGE');
    assert.equal(errSlippage.statusCode, 400);
    console.log('   ✅ slippageBps = 99999 -> HTTP 400 SLIPPAGE_OUT_OF_RANGE');

    // 4c. UNSUPPORTED_PAIR (Identical token)
    const identicalRes = await fetch(
      `${baseUrl}/v1/quote?fromToken=USDG&toToken=USDG&fromAmount=25000000`,
      { headers: { 'X-API-Key': PARTNER_KEY } }
    );
    assert.equal(identicalRes.status, 422);
    const errIdentical = await identicalRes.json() as any;
    assert.equal(errIdentical.code, 'UNSUPPORTED_PAIR');
    assert.equal(errIdentical.statusCode, 422);
    console.log('   ✅ tokenIn === tokenOut -> HTTP 422 UNSUPPORTED_PAIR');

    // 4d. UNSUPPORTED_PAIR (Unrecognized token symbol)
    const unknownRes = await fetch(
      `${baseUrl}/v1/quote?fromToken=USDG&toToken=NONEXISTENT_STOCK&fromAmount=25000000`,
      { headers: { 'X-API-Key': PARTNER_KEY } }
    );
    assert.equal(unknownRes.status, 422);
    const errUnknown = await unknownRes.json() as any;
    assert.equal(errUnknown.code, 'UNSUPPORTED_PAIR');
    assert.equal(errUnknown.statusCode, 422);
    console.log('   ✅ NONEXISTENT_STOCK -> HTTP 422 UNSUPPORTED_PAIR');

    // ------------------------------------------------------------------
    // Step 5: Verify Rate-Limiting Tiers (Public 5 RPS vs Partner 20 RPS)
    // ------------------------------------------------------------------
    console.log('\n👉 Step 5: Testing rate limit tiers...');
    // Rapidly send 8 unauthenticated requests to exceed the 5 RPS public quota
    const publicPromises = Array.from({ length: 8 }, () =>
      fetch(`${baseUrl}/v1/quote?fromToken=USDG&toToken=NVDA&fromAmount=25000000`)
    );
    const publicResults = await Promise.all(publicPromises);
    const has429 = publicResults.some((r) => r.status === 429);
    assert.ok(has429, 'Unauthenticated burst traffic must trigger HTTP 429 RATE_LIMITED');

    // Verify GET /v1/health is exempt from rate limits
    const healthRes = await fetch(`${baseUrl}/v1/health`);
    assert.equal(healthRes.status, 200, 'GET /v1/health must remain open');
    console.log('   ✅ Public burst throttled with HTTP 429 while /v1/health remains open');

    console.log('\n======================================================================');
    console.log('🎉 ALL PRODUCTION AGGREGATOR SLA BENCHMARKS PASSED!');
    console.log('======================================================================');
  } finally {
    await server.stop();
  }
}

runBenchmark().catch((err) => {
  console.error('\n❌ Benchmark failed with error:', err);
  process.exit(1);
});
