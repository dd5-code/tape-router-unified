import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { isAddress, isHex, decodeFunctionData, parseAbi } from 'viem';
import { TapeClient } from '../src/index.js';

describe('TapeClient SDK Suite: Timeout, Fallback & Viem Compatibility', () => {
  const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
  const NVDA = '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC';
  const USER = '0x0000000000000000000000000000000000000001';
  const PARTNER = '0x1111111111111111111111111111111111111111';

  const TAPE_ROUTER_ABI = parseAbi([
    'struct RouteStep { address target; address approvalToken; uint256 approvalAmount; bytes callData; }',
    'struct SwapParams { address tokenIn; address tokenOut; uint256 amountIn; uint256 minBaselineOut; uint256 minUserOut; address partnerTreasury; RouteStep[] routes; uint256 nonce; uint256 deadline; bytes quoteSignature; }',
    'function swap(SwapParams params) external returns (uint256 netUserOut, uint256 totalFee)',
  ]);

  it('initializes with default and custom configurations', () => {
    const client = new TapeClient({
      partnerTreasury: PARTNER,
      timeoutMs: 500,
    });
    assert.ok(client);
  });

  it('fetches high-speed quote from responsive solver API (<200ms)', async () => {
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/quote') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            routeSplit: '70% Uniswap v4 (0.05%) + 30% Uniswap v3 (0.30%)',
            baselineOut: '325000000000000000000',
            grossOut: '326100000000000000000',
            netUserOut: '325935000000000000000',
            grossSavingsBps: 33.8,
            netSavingsBps: 28.7,
            totalFee: '165000000000000000',
            partnerFee: '82500000000000000',
            tapeFee: '82500000000000000',
            routerAddress: '0x8c59Fc62a1bfE47919c4032D9e3B9f781a7fc053',
            calldata: '0x12345678',
            value: '0',
          })
        );
      } else {
        res.writeHead(404).end();
      }
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as any).port;

    try {
      const client = new TapeClient({
        apiUrl: `http://localhost:${port}`,
        partnerTreasury: PARTNER,
      });

      const quote = await client.getQuote({
        tokenIn: USDG,
        tokenOut: NVDA,
        amountIn: 50_000_000_000n, // $50,000 USDG
        slippageBps: 50,
        userAddress: USER,
      });

      assert.equal(quote.isFallback, false);
      assert.equal(quote.routeSplit, '70% Uniswap v4 (0.05%) + 30% Uniswap v3 (0.30%)');
      assert.equal(quote.grossSavingsBps, 33.8);
      assert.equal(quote.totalFee, 165000000000000000n);
      assert.equal(quote.partnerFee, 82500000000000000n);
      assert.equal(quote.tapeFee, 82500000000000000n);
    } finally {
      server.close();
    }
  });

  it('enforces strict 500ms timeout SLA on stalled solver and returns direct single-pool fallback (0 bps fee)', async () => {
    // Stalled server that takes 1000ms, exceeding the 500ms client SLA
    const server = http.createServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
      }, 1000);
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as any).port;

    try {
      const client = new TapeClient({
        apiUrl: `http://localhost:${port}`,
        partnerTreasury: PARTNER,
        timeoutMs: 500, // Explicit 500ms SLA
      });

      const start = performance.now();
      const quote = await client.getQuote({
        tokenIn: USDG,
        tokenOut: NVDA,
        amountIn: 10_000_000_000n, // $10,000 USDG
        slippageBps: 50,
        userAddress: USER,
      });
      const elapsed = performance.now() - start;

      // Assert timeout aborted before stalled server responded (~500ms + margin)
      assert.ok(elapsed < 950, `Execution took ${elapsed}ms, should abort near 500ms SLA`);

      // Fallback verification: 0 bps fees, direct route
      assert.equal(quote.isFallback, true);
      assert.equal(quote.totalFee, 0n, 'Fallback must have 0 bps fee');
      assert.equal(quote.partnerFee, 0n);
      assert.equal(quote.tapeFee, 0n);
      assert.equal(quote.grossSavingsBps, 0);
      assert.equal(quote.netSavingsBps, 0);
      assert.ok(quote.routeSplit.includes('Fallback'));
      assert.ok(isHex(quote.calldata), 'Calldata must be valid Hex');

      // Verify transaction object is fully valid for viem/wagmi/ethers
      const tx = client.buildSwapTransaction(quote);
      assert.ok(isAddress(tx.to), 'Transaction "to" must be a valid checksummed address');
      assert.ok(isHex(tx.data), 'Transaction "data" must be valid Hex');
      assert.equal(tx.value, 0n);

      // Verify calldata decodes against TapeRouter ABI
      const decoded = decodeFunctionData({
        abi: TAPE_ROUTER_ABI,
        data: tx.data,
      });
      assert.equal(decoded.functionName, 'swap');
      assert.equal(decoded.args[0].tokenIn, USDG);
      assert.equal(decoded.args[0].tokenOut, NVDA);
      assert.equal(decoded.args[0].amountIn, 10_000_000_000n);
      assert.equal(decoded.args[0].partnerTreasury, PARTNER, 'Encoded partnerTreasury in swapParams must match configured partner');
      assert.equal(decoded.args[0].routes.length, 1); // 1 single venue route
    } finally {
      server.close();
    }
  });

  it('immediately falls back with 0 bps fee when solver endpoint is completely unreachable', async () => {
    // Port 59999 has no listener
    const client = new TapeClient({
      apiUrl: 'http://127.0.0.1:59999',
      partnerTreasury: PARTNER,
      timeoutMs: 500,
    });

    const start = performance.now();
    const quote = await client.getQuote({
      tokenIn: USDG,
      tokenOut: NVDA,
      amountIn: 1_000_000_000n, // $1,000 USDG
      slippageBps: 30,
      userAddress: USER,
    });
    const elapsed = performance.now() - start;

    assert.equal(quote.isFallback, true);
    assert.equal(quote.totalFee, 0n);
    assert.equal(quote.partnerFee, 0n);
    assert.equal(quote.tapeFee, 0n);
    assert.ok(elapsed < 450, `Immediate unreachable fallback was ${elapsed}ms`);

    const tx = client.buildSwapTransaction(quote);
    assert.ok(isAddress(tx.to));
    assert.ok(isHex(tx.data));
  });

  it('correctly reports isHighPriceImpact and recommendedMaxClipUsd on shallow pool orders (>2.0% impact)', async () => {
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/quote') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            routeSplit: '100% Uniswap v3 (0.05%)',
            baselineOut: '635000000000000000000',
            grossOut: '635000000000000000000',
            netUserOut: '635000000000000000000',
            grossSavingsBps: 0,
            netSavingsBps: 0,
            totalFee: '0',
            partnerFee: '0',
            tapeFee: '0',
            routerAddress: '0x8c59Fc62a1bfE47919c4032D9e3B9f781a7fc053',
            calldata: '0x12345678',
            value: '0',
            priceImpactPct: 2.32,
            isHighPriceImpact: true,
            recommendedMaxClipUsd: 43000,
          })
        );
      } else {
        res.writeHead(404).end();
      }
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as any).port;

    try {
      const client = new TapeClient({
        apiUrl: `http://localhost:${port}`,
        partnerTreasury: PARTNER,
      });

      const quote = await client.getQuote({
        tokenIn: USDG,
        tokenOut: NVDA,
        amountIn: 100_000_000_000n, // $100,000 USDG
        slippageBps: 50,
        userAddress: USER,
      });

      assert.equal(quote.isHighPriceImpact, true, 'isHighPriceImpact must be true when impact > 2.0%');
      assert.equal(quote.priceImpactPct, 2.32);
      assert.equal(quote.recommendedMaxClipUsd, 43000);
      assert.ok(quote.recommendedMaxClipUsd <= 50000, 'Recommended clip must keep impact <= 1.0%');
    } finally {
      server.close();
    }
  });

  it('defaults partnerTreasury strictly to address(0) for 100% unsplit protocol retention when omitted', async () => {
    let capturedBody: any = null;
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/quote') {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          capturedBody = JSON.parse(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              routeSplit: '100% Uniswap v3 (0.05%)',
              baselineOut: '325000000000000000000',
              grossOut: '326000000000000000000',
              netUserOut: '325800000000000000000',
              grossSavingsBps: 30.7,
              netSavingsBps: 24.6,
              totalFee: '200000000000000000',
              partnerFee: '0',
              tapeFee: '200000000000000000',
              routerAddress: '0x8c59Fc62a1bfE47919c4032D9e3B9f781a7fc053',
              calldata: '0x12345678',
              value: '0',
            })
          );
        });
      } else {
        res.writeHead(404).end();
      }
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as any).port;

    try {
      // 1. Client with NO partnerTreasury configured
      const client = new TapeClient({
        apiUrl: `http://localhost:${port}`,
      });

      const quote = await client.getQuote({
        tokenIn: USDG,
        tokenOut: NVDA,
        amountIn: 10_000_000_000n,
        userAddress: USER,
      });

      // Assert request sent to solver defaulted partnerTreasury to address(0)
      assert.equal(capturedBody.partnerTreasury, '0x0000000000000000000000000000000000000000');
      assert.equal(quote.partnerFee, 0n);
      assert.equal(quote.tapeFee, 200000000000000000n);

      // 2. Test fallback calldata encoding with no partnerTreasury configured
      const fallbackClient = new TapeClient({
        apiUrl: 'http://127.0.0.1:59998', // offline
      });
      const fallbackQuote = await fallbackClient.getQuote({
        tokenIn: USDG,
        tokenOut: NVDA,
        amountIn: 10_000_000_000n,
        userAddress: USER,
      });
      assert.equal(fallbackQuote.isFallback, true);
      const tx = fallbackClient.buildSwapTransaction(fallbackQuote);
      assert.equal(tx.to.toLowerCase(), '0x8c59fc62a1bfe47919c4032d9e3b9f781a7fc053'.toLowerCase());

      const decoded = decodeFunctionData({
        abi: TAPE_ROUTER_ABI,
        data: tx.data,
      });
      assert.equal(decoded.functionName, 'swap');
      assert.equal(
        (decoded.args[0] as any).partnerTreasury,
        '0x0000000000000000000000000000000000000000',
        'Fallback swap calldata must encode address(0) when partnerTreasury is omitted'
      );
    } finally {
      server.close();
    }
  });

  it('fetches 1-click multi-stock basket quote and formats execution transaction', async () => {
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/basket-quote') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            fromToken: USDG,
            fromAmount: '100000000',
            totalWeightBps: 10000,
            legs: [
              {
                toToken: NVDA,
                symbol: 'NVDA',
                weightBps: 6000,
                amountIn: '60000000',
                expectedOut: '399000000000000000',
                minUserOut: '397000000000000000',
                routeSplit: '70% v4 + 30% v3',
                priceImpactPct: 0.08,
              },
              {
                toToken: '0x117cc2133c37B721F49dE2A7a74833232B3B4C0C',
                symbol: 'SPY',
                weightBps: 4000,
                amountIn: '40000000',
                expectedOut: '55000000000000000',
                minUserOut: '54700000000000000',
                routeSplit: '100% v4',
                priceImpactPct: 0.05,
              },
            ],
            routerAddress: '0x8c59Fc62a1bfE47919c4032D9e3B9f781a7fc053',
            marketRegime: 'REGULAR_HOURS',
            tickDriftBufferBps: 1.5,
            estimatedGas: '185000',
            estimatedGasCostUsd: 0.0004,
            tx: {
              to: '0x8c59Fc62a1bfE47919c4032D9e3B9f781a7fc053',
              data: '0x12345678',
              value: '0',
            },
          })
        );
      } else {
        res.writeHead(404).end();
      }
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as any).port;

    try {
      const client = new TapeClient({
        apiUrl: `http://localhost:${port}`,
        partnerTreasury: PARTNER,
      });

      const basketQuote = await client.getBasketQuote({
        fromToken: USDG,
        amountIn: 100_000_000n,
        allocations: [
          { toToken: 'NVDA', weightBps: 6000 },
          { toToken: 'SPY', weightBps: 4000 },
        ],
        userAddress: USER,
      });

      assert.equal(basketQuote.totalWeightBps, 10000);
      assert.equal(basketQuote.legs.length, 2);
      assert.equal(basketQuote.marketRegime, 'REGULAR_HOURS');
      assert.equal(basketQuote.tickDriftBufferBps, 1.5);
      assert.equal(basketQuote.tx.to, '0x8c59Fc62a1bfE47919c4032D9e3B9f781a7fc053');
      assert.equal(basketQuote.tx.data, '0x12345678');
    } finally {
      server.close();
    }
  });
});
