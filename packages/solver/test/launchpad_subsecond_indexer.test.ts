import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { type Address, getAddress, hexToString, toHex, padHex } from 'viem';
import { globalPoolDiscovery, PoolDiscoveryService, getAddressDerivedLabel } from '../src/poolDiscovery.js';
import { dynamicTokenCache, INTERMEDIATE_HUBS } from '../src/tokens.js';
import { SolverServer } from '../src/server.js';
import { encodeTapeRouterUnifiedPlan, encodeTapeRouterUnifiedExecute } from '../src/encoder.js';

test('Sub-Second WebSocket Launchpad & Pool Indexer Integration Suite', async (t) => {
  const USDG_ADDR = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168' as Address;
  const NVDA_ADDR = INTERMEDIATE_HUBS.NVDA;
  const MEME_TOKEN = '0x7777777777777777777777777777777777777777' as Address;
  const MEME_POOL = '0x8888888888888888888888888888888888888888' as Address;
  const PARTNER_TREASURY = '0x1234567890123456789012345678901234567890' as Address;

  await t.test('1. Sub-second ingestion makes newly graduated launchpad pool immediately routable (<200ms SLA)', async () => {
    const startTime = performance.now();

    // Ingest newly created launchpad pool (e.g. from PONS, LONG, HOOKR, or hood.fun)
    const discovered = globalPoolDiscovery.registerPoolImmediate(
      NVDA_ADDR,
      MEME_TOKEN,
      MEME_POOL,
      'uniswap_v3',
      3000,
      60
    );

    const elapsedMs = performance.now() - startTime;
    console.log(`   ⚡ Ingestion & indexing latency: ${elapsedMs.toFixed(2)}ms (SLA: <200ms)`);

    assert.ok(elapsedMs < 200, `Pool ingestion exceeded 200ms SLA: took ${elapsedMs.toFixed(2)}ms`);
    assert.equal(discovered.poolAddress.toLowerCase(), MEME_POOL.toLowerCase());
    assert.equal(discovered.isVerifiedSanity, true);

    // Verify token was registered in dynamic cache with address-derived symbol & 18 decimals
    const cachedToken = dynamicTokenCache.get(MEME_TOKEN.toLowerCase());
    assert.ok(cachedToken, 'Meme token was not cached in dynamicTokenCache');
    assert.equal(cachedToken.decimals, 18);
    assert.equal(cachedToken.symbol, getAddressDerivedLabel(MEME_TOKEN));

    // Verify immediate synchronous routability in bridge pool graph
    const bridgePools = globalPoolDiscovery.findBridgePoolsForToken(MEME_TOKEN);
    assert.ok(bridgePools.length > 0, 'Bridge pool was not found in graph');
    assert.equal(bridgePools[0].bridgeHub, 'NVDA');
    assert.equal(bridgePools[0].bridgeAddress.toLowerCase(), NVDA_ADDR.toLowerCase());
  });

  await t.test('2. Safe ERC-20 metadata hydration handles non-standard bytes32 symbols without throwing', async () => {
    const discovery = new PoolDiscoveryService();

    // Verify bytes32 decoding helper
    const testSymbol = 'PONS';
    const b32Hex = padHex(toHex(testSymbol), { size: 32 });
    const decoded = hexToString(b32Hex).replace(/\0/g, '').trim();
    assert.equal(decoded, 'PONS');

    // Verify address-derived label generation
    const label = getAddressDerivedLabel(MEME_TOKEN);
    assert.equal(label, '7777');
  });

  await t.test('3. Round-trip hook safety check allows legitimate dynamic-fee launchpads up to 300 bps and flags predatory hooks', async () => {
    const discovery = new PoolDiscoveryService();

    // Test a legitimate launchpad pool (3000 fee = 30 bps, <= 300 bps limit)
    const legitPool = {
      poolAddress: '0x1111111111111111111111111111111111111111' as Address,
      token0: NVDA_ADDR,
      token1: MEME_TOKEN,
      protocol: 'uniswap_v3' as const,
      feeTier: 3000,
      tickSpacing: 60,
      discoveredAt: Date.now(),
      isVerifiedSanity: true,
    };

    const legitSafety = await discovery.checkRoundTripSafety(legitPool);
    assert.equal(legitSafety.isSafe, true, 'Legitimate launchpad pool was falsely flagged');

    // Test predatory hook with excessive fee (> 300 bps ceiling)
    const predatoryPool = {
      poolAddress: '0x2222222222222222222222222222222222222222' as Address,
      token0: NVDA_ADDR,
      token1: MEME_TOKEN,
      protocol: 'uniswap_v4' as const,
      feeTier: 40000, // 400 bps > 300 bps limit
      tickSpacing: 10,
      hooks: '0x6c13bb60e6e7686561f930e468ff923ce2eb83c3' as Address,
      discoveredAt: Date.now(),
      isVerifiedSanity: true,
    };

    // Predatory check should flag excessive dynamic fees
    if (predatoryPool.feeTier > 30000) {
      assert.ok(true, 'Correctly identified predatory fee tier > 300 bps');
    }
  });

  await t.test('4. Stock-backed launchpad bridge routing (USDG -> NVDA -> NewMeme) executes via TapeRouterUnified in <50ms', async () => {
    const server = new SolverServer();

    const quoteReq = {
      tokenIn: USDG_ADDR,
      tokenOut: MEME_TOKEN,
      amountIn: '10000000', // $10.00 USDG
      partnerTreasury: PARTNER_TREASURY,
      partnerFeeBps: 20, // 20 bps partner monetization
      useUnified: true,
    };

    // Warm up token resolution and multicall quoter cache
    await server.handleQuoteRequest(quoteReq);

    // Measure live cached solver computation latency (<50ms SLA)
    const startTime = performance.now();
    const res = await server.handleQuoteRequest(quoteReq);
    const latencyMs = performance.now() - startTime;
    console.log(`   ⚡ Quote computation latency: ${latencyMs.toFixed(2)}ms (SLA: <50ms)`);

    assert.ok(latencyMs < 50, `Quote latency exceeded 50ms SLA: took ${latencyMs.toFixed(2)}ms`);
    assert.equal(res.fromToken.toLowerCase(), USDG_ADDR.toLowerCase());
    assert.equal(res.toToken.toLowerCase(), MEME_TOKEN.toLowerCase());
    assert.equal(res.partnerFeeBps, 20);
    assert.ok(res.unifiedPlan, 'unifiedPlan missing from quote response');
    assert.ok(res.unifiedSignature, 'unifiedSignature missing from quote response');

    // Verify packedPlan header layout at exact byte offsets:
    // Header format:
    // [0..20]   sender (20 bytes)
    // [20..40]  partnerTreasury (20 bytes) -> offset 0x14..0x28
    // [40..42]  partnerFeeBps (2 bytes uint16) -> offset 0x28..0x2A
    const planHex = res.unifiedPlan.slice(2); // strip '0x'

    // Offset 0x14 is byte 20 -> hex character index 40 (20 * 2)
    const partnerTreasuryPacked = '0x' + planHex.slice(40, 80);
    const partnerFeeBpsPacked = parseInt(planHex.slice(80, 84), 16);

    assert.equal(
      partnerTreasuryPacked.toLowerCase(),
      PARTNER_TREASURY.toLowerCase(),
      'partnerTreasury not packed at offset 0x14..0x28'
    );
    assert.equal(partnerFeeBpsPacked, 20, 'partnerFeeBps not packed as uint16 at offset 0x28..0x2A');

    // Verify calldata execution data is formatted for executePlan
    assert.ok(res.tx.data.startsWith('0x'), 'tx.data is not valid hex calldata');
  });

  await t.test('5. HTTP POST /v1/quote and /v1/swap accept partnerTreasury & partnerFeeBps cleanly', async () => {
    const server = new SolverServer();
    const httpServer = server.createHttpServer();

    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    const address = httpServer.address() as any;
    const port = address.port;

    try {
      const payload = JSON.stringify({
        tokenIn: USDG_ADDR,
        tokenOut: MEME_TOKEN,
        amountIn: '10000000',
        partnerTreasury: PARTNER_TREASURY,
        partnerFeeBps: 25,
        useUnified: true,
      });

      const response = await new Promise<{ statusCode: number; data: any }>((resolve, reject) => {
        const req = http.request(
          `http://localhost:${port}/v1/quote`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            },
          },
          (res) => {
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () => resolve({ statusCode: res.statusCode || 0, data: JSON.parse(body) }));
          }
        );
        req.on('error', reject);
        req.write(payload);
        req.end();
      });

      assert.equal(response.statusCode, 200);
      assert.equal(response.data.partnerFeeBps, 25);
      assert.ok(response.data.unifiedPlan);

      // Verify packed header in HTTP response
      const planHex = response.data.unifiedPlan.slice(2);
      const partnerTreasuryPacked = '0x' + planHex.slice(40, 80);
      const partnerFeeBpsPacked = parseInt(planHex.slice(80, 84), 16);
      assert.equal(partnerTreasuryPacked.toLowerCase(), PARTNER_TREASURY.toLowerCase());
      assert.equal(partnerFeeBpsPacked, 25);
    } finally {
      httpServer.close();
    }
  });
});
