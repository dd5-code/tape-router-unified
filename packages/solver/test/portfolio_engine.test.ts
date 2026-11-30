import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { NetDeltaPortfolioEngine } from '../src/portfolioEngine.js';
import { SolverServer } from '../src/server.js';
import { CONTRACT_ADDRESSES, TAPE_ROUTER_ABI } from '../src/config.js';
import { USDG_ADDRESS, WETH_ADDRESS } from '../src/triangleRouter.js';
import { createPublicClient, http as viemHttp, verifyTypedData, decodeFunctionData, type Address } from 'viem';
import { ROBINHOOD_CHAIN } from '../src/config.js';

describe('Atomic Multi-Basket & Net-Delta Portfolio Rebalancing Engine', () => {
  const NVDA = '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC' as const;
  const TSLA = '0x322F0929c4625eD5bAd873c95208D54E1c003b2d' as const;
  const SPY  = '0x117cc2133c37B721F49dE2A7a74833232B3B4C0C' as const;
  const USDG = USDG_ADDRESS;

  const client = createPublicClient({
    chain: ROBINHOOD_CHAIN,
    transport: viemHttp('https://rpc.mainnet.chain.robinhood.com'),
  });

  const testSignerAccount = {
    address: '0xcF2d1e8b2747D83f57a3090EA71c61373870dD14' as Address,
    signTypedData: async (typedData: any) => {
      // Mock signature for testing
      return '0x111111111111111111111111111111111111111111111111111111111111111122222222222222222222222222222222222222222222222222222222222222221b' as `0x${string}`;
    },
  };

  test('computeNetDeltas correctly nets overlapping holdings and saves AMM volume', async () => {
    // User holds: 5 NVDA, 2 TSLA, 300 USDG
    // Inputs: NVDA 5 ($765.75), TSLA 2 ($491), USDG 300 ($300) -> Gross ~$1,556.75
    // Target outputs: NVDA 40% ($622.70), TSLA 35% ($544.86), SPY 25% ($389.19)
    const inputs = [
      { token: 'NVDA', amountIn: (5n * 10n ** 18n).toString() },
      { token: 'TSLA', amountIn: (2n * 10n ** 18n).toString() },
      { token: 'USDG', amountIn: (300n * 10n ** 6n).toString() },
    ];

    const outputs = [
      { token: 'NVDA', targetWeightBps: 4000 },
      { token: 'TSLA', targetWeightBps: 3500 },
      { token: 'SPY',  targetWeightBps: 2500 },
    ];

    const netResult = await NetDeltaPortfolioEngine.computeNetDeltas(inputs, outputs, client);

    // Verify gross valuation
    assert.ok(netResult.grossInputUsd > 1500, 'Gross input USD should be around $1,556');
    assert.strictEqual(netResult.netDeltas.length, 4, 'Should produce 4 net deltas across the 4 portfolio assets');

    // Overlapping NVDA & TSLA should net out!
    // NVDA was 5, target ~$622.70 is ~4.06 NVDA -> Sell ~0.93 NVDA
    const nvdaDelta = netResult.netDeltas.find((d) => d.symbol === 'NVDA');
    assert.ok(nvdaDelta, 'NVDA delta should exist');
    assert.strictEqual(nvdaDelta?.action, 'SELL', 'Excess NVDA should be netted to SELL');

    // SPY had 0 initial holdings -> BUY full target
    const spyDelta = netResult.netDeltas.find((d) => d.symbol === 'SPY');
    assert.ok(spyDelta, 'SPY delta should exist');
    assert.strictEqual(spyDelta?.action, 'BUY', 'New position SPY should be BUY');

    // Check volume savings
    assert.ok(
      netResult.volumeSavedPct >= 30,
      `Net delta compression should save AMM volume (achieved ${netResult.volumeSavedPct}%)`
    );
    assert.ok(
      netResult.estimatedAmmFeeSavedUsd > 0,
      'Should report AMM fee savings in USD'
    );
  });

  test('buildPortfolioBasketQuote handles 1-to-3 buy basket with 5 bps protocol fee', async () => {
    const quote = await NetDeltaPortfolioEngine.buildPortfolioBasketQuote(
      {
        inputs: [{ token: 'USDG', amountIn: (1000n * 10n ** 6n).toString() }],
        outputs: [
          { token: 'NVDA', targetWeightBps: 4000 },
          { token: 'TSLA', targetWeightBps: 3500 },
          { token: 'SPY',  targetWeightBps: 2500 },
        ],
        sender: '0xc4fdfB0a8E6bB67Ff80AFF5De7DEF3EB40ef175b',
        slippageBps: 50,
      },
      client,
      CONTRACT_ADDRESSES.DEFAULT_TAPE_ROUTER,
      testSignerAccount
    );

    assert.strictEqual(quote.inputs.length, 1, 'Should have 1 input token');
    assert.strictEqual(quote.outputs.length, 3, 'Should have 3 output tokens');
    assert.strictEqual(quote.legs.length, 3, 'Should generate 3 legs');
    assert.strictEqual(quote.protocolFeeBps, 5, 'Protocol fee must be strictly 5 bps (0.05%)');
    assert.ok(quote.tx.data.startsWith('0x'), 'Transaction calldata must be valid hex');
    assert.strictEqual(quote.tx.to.toLowerCase(), CONTRACT_ADDRESSES.DEFAULT_TAPE_ROUTER.toLowerCase());
  });

  test('buildPortfolioBasketQuote scales partnerFeeBps by 10 for TapeRouter (10 bps API -> 100 contract units)', async () => {
    const partnerTreasury = '0xAe5183f6b766719F18a3B3Bd01D6bCEfA5BacBE3' as Address;
    const apiPartnerFeeBps = 10; // Standard 10 bps (0.10%)
    let signedMessage: any = null;

    const mockSigner = {
      address: '0xcF2d1e8b2747D83f57a3090EA71c61373870dD14' as Address,
      signTypedData: async (typedData: any) => {
        signedMessage = typedData.message;
        return '0x1234' as `0x${string}`;
      },
    };

    const quote = await NetDeltaPortfolioEngine.buildPortfolioBasketQuote(
      {
        inputs: [{ token: 'USDG', amountIn: (1000n * 10n ** 6n).toString() }],
        outputs: [
          { token: 'NVDA', targetWeightBps: 5000 },
          { token: 'TSLA', targetWeightBps: 5000 },
        ],
        sender: '0xc4fdfB0a8E6bB67Ff80AFF5De7DEF3EB40ef175b',
        slippageBps: 50,
        partnerFeeBps: apiPartnerFeeBps,
        partnerTreasury,
      },
      client,
      CONTRACT_ADDRESSES.DEFAULT_TAPE_ROUTER,
      mockSigner
    );

    // API-level responses show standard 10 bps
    assert.strictEqual(quote.partnerFeeBps, 10, 'quote.partnerFeeBps must report 10 bps');
    assert.strictEqual(quote.protocolFeeBps, 5, 'quote.protocolFeeBps must report 5 bps');
    assert.ok(quote.partnerFeeUsd > 0, 'Partner fee in USD must be positive');

    // EIP-712 Attestation signed message must have partnerFeeBps scaled by 10 (100n)
    assert.ok(signedMessage, 'Quote signer must have been called');
    assert.strictEqual(signedMessage.partnerFeeBps, 100n, 'EIP-712 signed partnerFeeBps must be scaled by 10 to 100n');

    // Decode generated calldata targeting swapRebalanceBasket
    const decoded = decodeFunctionData({
      abi: TAPE_ROUTER_ABI,
      data: quote.calldata,
    });
    assert.strictEqual(decoded.functionName, 'swapRebalanceBasket');
    const params = (decoded.args as any)[0];
    assert.strictEqual(params.partnerFeeBps, 100n, 'Calldata params.partnerFeeBps must be 100n (scaled by 10 for BPS_DENOMINATOR = 100,000)');
    assert.strictEqual(params.partnerTreasury.toLowerCase(), partnerTreasury.toLowerCase());
  });

  // End-to-end HTTP Server Tests
  describe('HTTP Endpoints /v1/basket/quote and /v1/basket/swap', () => {
    let server: SolverServer;
    let httpServer: http.Server;
    const testPort = 3977;

    before(async () => {
      server = new SolverServer();
      httpServer = server.createHttpServer();
      await new Promise<void>((resolve) => httpServer.listen(testPort, resolve));
    });

    after(async () => {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    });

    test('POST /v1/basket/quote serves 1-to-3 basket quote', async () => {
      const payload = JSON.stringify({
        inputs: [{ token: 'USDG', amountIn: '500000000' }],
        outputs: [
          { token: 'NVDA', targetWeightBps: 5000 },
          { token: 'TSLA', targetWeightBps: 5000 },
        ],
        slippageBps: 50,
      });

      const res = await fetch(`http://127.0.0.1:${testPort}/v1/basket/quote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
      });

      assert.strictEqual(res.status, 200, 'POST /v1/basket/quote should return 200');
      const body = await res.json() as any;
      assert.strictEqual(body.inputs.length, 1);
      assert.strictEqual(body.outputs.length, 2);
      assert.strictEqual(body.protocolFeeBps, 5);
      assert.ok(body.tx.data);
    });

    test('POST /v1/basket/swap serves Many-to-Many portfolio rebalance', async () => {
      const payload = JSON.stringify({
        inputs: [
          { token: 'NVDA', amountIn: '1000000000000000000' },
          { token: 'USDG', amountIn: '200000000' },
        ],
        outputs: [
          { token: 'TSLA', targetWeightBps: 5000 },
          { token: 'SPY',  targetWeightBps: 5000 },
        ],
        slippageBps: 50,
      });

      const res = await fetch(`http://127.0.0.1:${testPort}/v1/basket/swap`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
      });

      assert.strictEqual(res.status, 200, 'POST /v1/basket/swap should return 200');
      const body = await res.json() as any;
      assert.strictEqual(body.inputs.length, 2);
      assert.strictEqual(body.outputs.length, 2);
      assert.ok(body.netDeltas.length >= 2);
      assert.ok(body.tx.data);
    });

    test('POST /v1/basket/quote rejects invalid requests without inputs/outputs', async () => {
      const res = await fetch(`http://127.0.0.1:${testPort}/v1/basket/quote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ foo: 'bar' }),
      });

      assert.strictEqual(res.status, 400, 'Invalid request should return 400');
      const body = await res.json() as any;
      assert.strictEqual(body.code, 'INVALID_AMOUNT');
    });
  });
});
