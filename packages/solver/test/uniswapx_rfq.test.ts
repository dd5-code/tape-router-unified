/**
 * Unit & Warm Latency Tests for `POST /v1/uniswapx/rfq` (UniswapX RFQ Quoter Webhook)
 */

import assert from 'node:assert/strict';
import { SolverServer } from '../src/server.js';
import { DEFAULT_UNISWAPX_FILLER } from '../src/uniswapxRfq.js';
import { globalPriceOracle } from '../src/priceOracle.js';

const PORT = 3977;
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const NVDA = '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC';

async function main() {
  process.env.TAPE_UNISWAPX_FILLER_ADDRESS = DEFAULT_UNISWAPX_FILLER;
  process.env.UNISWAPX_RFQ_BUFFER_BPS = '5';
  process.env.UNISWAPX_RFQ_TIMEOUT_MS = '3000'; // allow cold warmup on first hit

  const server = new SolverServer();
  await server.start(PORT);
  const url = `http://127.0.0.1:${PORT}/v1/uniswapx/rfq`;

  try {
    // Warm up oracle & quoter caches for USDG <-> NVDA
    await Promise.all([
      globalPriceOracle.resolvePrice('WETH').catch(() => undefined),
      globalPriceOracle.resolvePrice('NVDA').catch(() => undefined),
    ]);
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: 'warmup-in',
        chainId: 4663,
        tokenIn: USDG,
        tokenOut: NVDA,
        amount: '100000000',
        type: 'EXACT_INPUT',
      }),
    });
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: 'warmup-out',
        chainId: 4663,
        tokenIn: USDG,
        tokenOut: NVDA,
        amount: '500000000000000000',
        type: 'EXACT_OUTPUT',
      }),
    });

    // 1. Valid 4663 EXACT_INPUT (< 50 ms warm)
    const t0 = performance.now();
    const resIn = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: 'req-exact-in-1',
        quoteId: 'quote-exact-in-1',
        chainId: 4663,
        tokenInChainId: 4663,
        tokenOutChainId: 4663,
        tokenIn: USDG,
        tokenOut: NVDA,
        amount: '100000000',
        type: 'EXACT_INPUT',
      }),
    });
    const exactInMs = performance.now() - t0;
    assert.equal(resIn.status, 200, 'EXACT_INPUT 4663 must return 200');
    const bodyIn = (await resIn.json()) as any;
    assert.equal(bodyIn.requestId, 'req-exact-in-1');
    assert.equal(bodyIn.quoteId, 'quote-exact-in-1');
    assert.equal(bodyIn.chainId, 4663);
    assert.equal(bodyIn.filler.toLowerCase(), DEFAULT_UNISWAPX_FILLER.toLowerCase());
    assert.equal(bodyIn.amountIn, '100000000');
    assert.ok(BigInt(bodyIn.amountOut) > 0n, 'EXACT_INPUT amountOut must be > 0');
    assert.ok(exactInMs < 50, `Warm EXACT_INPUT latency (${exactInMs.toFixed(1)}ms) must be < 50ms`);
    console.log(`  [PASS] EXACT_INPUT 4663 -> 200 OK (${exactInMs.toFixed(1)}ms) | amountOut=${bodyIn.amountOut} | filler=${bodyIn.filler}`);

    // 2. Valid 4663 EXACT_OUTPUT (< 50 ms warm)
    const t1 = performance.now();
    const resOut = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: 'req-exact-out-1',
        quoteId: 'quote-exact-out-1',
        chainId: 4663,
        tokenIn: USDG,
        tokenOut: NVDA,
        amount: '500000000000000000',
        type: 'EXACT_OUTPUT',
      }),
    });
    const exactOutMs = performance.now() - t1;
    assert.equal(resOut.status, 200, 'EXACT_OUTPUT 4663 must return 200');
    const bodyOut = (await resOut.json()) as any;
    assert.equal(bodyOut.requestId, 'req-exact-out-1');
    assert.equal(bodyOut.chainId, 4663);
    assert.equal(bodyOut.filler.toLowerCase(), DEFAULT_UNISWAPX_FILLER.toLowerCase());
    assert.equal(bodyOut.amountOut, '500000000000000000');
    assert.ok(BigInt(bodyOut.amountIn) > 0n, 'EXACT_OUTPUT amountIn must be > 0');
    assert.ok(exactOutMs < 50, `Warm EXACT_OUTPUT latency (${exactOutMs.toFixed(1)}ms) must be < 50ms`);
    console.log(`  [PASS] EXACT_OUTPUT 4663 -> 200 OK (${exactOutMs.toFixed(1)}ms) | amountIn=${bodyOut.amountIn} | filler=${bodyOut.filler}`);

    // 3. Non-4663 chains & unquotable pairs -> 204 with empty body
    for (const [label, payload] of [
      ['Ethereum Mainnet (chainId=1)', { requestId: 'r1', chainId: 1, tokenIn: USDG, tokenOut: NVDA, amount: '1000000', type: 'EXACT_INPUT' }],
      ['Cross-chain (tokenOutChainId=42161)', { requestId: 'r2', chainId: 4663, tokenInChainId: 4663, tokenOutChainId: 42161, tokenIn: USDG, tokenOut: NVDA, amount: '1000000', type: 'EXACT_INPUT' }],
      ['Identical token pair', { requestId: 'r3', chainId: 4663, tokenIn: USDG, tokenOut: USDG, amount: '1000000', type: 'EXACT_INPUT' }],
      ['Zero amount', { requestId: 'r4', chainId: 4663, tokenIn: USDG, tokenOut: NVDA, amount: '0', type: 'EXACT_INPUT' }],
    ] as Array<[string, Record<string, any>]>) {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const txt = await r.text();
      assert.equal(r.status, 204, `${label} must return 204`);
      assert.equal(txt, '', `${label} must return empty body`);
      console.log(`  [PASS] ${label} -> 204 No Content (empty body)`);
    }

    // 4. Circuit-breaker notification -> 200 OK + logs [UNISWAPX_CIRCUIT_BREAKER]
    let sawAlert = false;
    const origError = console.error;
    console.error = (...args: any[]) => {
      if (String(args[0] || '').includes('[UNISWAPX_CIRCUIT_BREAKER]')) sawAlert = true;
      origError(...args);
    };
    const futureTs = Math.floor(Date.now() / 1000) + 900;
    const cbRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blockUntilTimestamp: futureTs }),
    });
    console.error = origError;
    assert.equal(cbRes.status, 200, 'Circuit breaker payload must return 200');
    assert.ok(sawAlert, 'Circuit breaker must log [UNISWAPX_CIRCUIT_BREAKER]');
    console.log(`  [PASS] Circuit breaker { blockUntilTimestamp: ${futureTs} } -> 200 OK + alert logged`);

    console.log('\n✅ ALL UNISWAPX RFQ QUOTER WEBHOOK TESTS PASSED!');
  } finally {
    await server.stop();
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ UniswapX RFQ test FAILED:', err);
    process.exit(1);
  });
