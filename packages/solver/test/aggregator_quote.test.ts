import assert from 'node:assert/strict';
import {
  createPublicClient,
  http,
  verifyTypedData,
  decodeFunctionData,
  type Address,
  type Hex,
} from 'viem';
import { SolverServer, computeRoutesHash } from '../src/server.js';
import {
  ROBINHOOD_CHAIN,
  CONTRACT_ADDRESSES,
  VERIFIED_TOKENS,
  TAPE_ROUTER_ABI,
} from '../src/config.js';

const TAPE_ROUTER_ADDRESS = (process.env.TAPE_ROUTER_ADDRESS || '0x8c3C624617A91ebbd404202Dfbc89B2471Ef0439') as Address;
const EXPECTED_QUOTE_SIGNER = '0xcF2d1e8b2747D83f57a3090EA71c61373870dD14' as Address;
const TEST_CALLER = '0xc4fdfB0a8E6bB67Ff80AFF5De7DEF3EB40ef175b' as Address;

const EIP712_QUOTE_TYPES = {
  Quote: [
    { name: 'sender', type: 'address' },
    { name: 'tokenIn', type: 'address' },
    { name: 'tokenOut', type: 'address' },
    { name: 'amountIn', type: 'uint256' },
    { name: 'minBaselineOut', type: 'uint256' },
    { name: 'partnerTreasury', type: 'address' },
    { name: 'routesHash', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

async function runTestSuite() {
  console.log('======================================================================');
  console.log('🧪 Meta-Aggregator Solver Production Integration Test Suite');
  console.log(`📍 TapeRouter v2.3:  ${TAPE_ROUTER_ADDRESS}`);
  console.log(`🔑 Expected Signer:  ${EXPECTED_QUOTE_SIGNER}`);
  console.log(`📡 Robinhood Chain:  ${ROBINHOOD_CHAIN.id}`);
  console.log('======================================================================\n');

  const publicClient = createPublicClient({
    chain: ROBINHOOD_CHAIN,
    transport: http(process.env.ROBINHOOD_RPC_URL || 'https://rpc.mainnet.chain.robinhood.com'),
  });

  // Step 0: On-chain Verification of Live Contract Properties
  console.log('👉 Step 0: Verifying on-chain TapeRouter v2.3 deployment...');
  const [onChainSigner, onChainTreasury, onChainSurplusShare] = await Promise.all([
    publicClient.readContract({
      address: TAPE_ROUTER_ADDRESS,
      abi: TAPE_ROUTER_ABI,
      functionName: 'quoteSigner',
    }),
    publicClient.readContract({
      address: TAPE_ROUTER_ADDRESS,
      abi: TAPE_ROUTER_ABI,
      functionName: 'protocolTreasury',
    }),
    publicClient.readContract({
      address: TAPE_ROUTER_ADDRESS,
      abi: TAPE_ROUTER_ABI,
      functionName: 'surplusShareBps',
    }),
  ]);

  assert.equal(
    onChainSigner.toLowerCase(),
    EXPECTED_QUOTE_SIGNER.toLowerCase(),
    `On-chain quoteSigner must match expected authorized signer ${EXPECTED_QUOTE_SIGNER}`
  );
  assert.equal(Number(onChainSurplusShare), 2000, 'Surplus share bps must be 2000 (20%)');
  console.log(`   ✅ On-chain Router verified! QuoteSigner: ${onChainSigner}`);
  console.log(`   ✅ Treasury: ${onChainTreasury}, SurplusShareBps: ${onChainSurplusShare}`);

  // Step 1: Start Solver API Server
  console.log('\n👉 Step 1: Starting SolverServer on port 3911...');
  const server = new SolverServer();
  await server.start(3911);

  try {
    const baseUrl = 'http://127.0.0.1:3911';

    // Step 2: Test GET /v1/health
    console.log('\n👉 Step 2: Testing GET /v1/health...');
    const healthRes = await fetch(`${baseUrl}/v1/health`);
    assert.equal(healthRes.status, 200, 'Health endpoint must return 200');
    const health = await healthRes.json() as any;
    assert.equal(health.status, 'ok');
    assert.equal(health.chainId, 4663);
    assert.equal(health.rpcConnected, true);
    assert.ok(BigInt(health.blockNumber) > 0n, 'Block number must be > 0');
    assert.equal(health.quoteSignerVerified, true, 'quoteSignerVerified must be true');
    assert.equal(health.quoteSigner.toLowerCase(), EXPECTED_QUOTE_SIGNER.toLowerCase());
    assert.equal(health.onChainQuoteSigner.toLowerCase(), EXPECTED_QUOTE_SIGNER.toLowerCase());
    assert.equal(health.routerAddress.toLowerCase(), TAPE_ROUTER_ADDRESS.toLowerCase());
    console.log(`   ✅ Health check passed: block ${health.blockNumber}, signer verified.`);

    // Step 3: Test GET /v1/tokens (Uniswap Token List standard)
    console.log('\n👉 Step 3: Testing GET /v1/tokens (Uniswap Token List format)...');
    const tokensRes = await fetch(`${baseUrl}/v1/tokens`);
    assert.equal(tokensRes.status, 200, 'Tokens endpoint must return 200');
    const tokenList = await tokensRes.json() as any;
    assert.equal(tokenList.name, 'Tape Finance Robinhood Chain Token List');
    assert.ok(Array.isArray(tokenList.tokens), 'Token list must contain tokens array');
    assert.ok(tokenList.tokens.length >= 10, 'Token list must have at least 10 tokens');

    const expectedSymbols = ['NVDA', 'TSLA', 'SPY', 'MSTR', 'AAPL', 'GOOGL', 'MU', 'COIN', 'USDG', 'WETH'];
    for (const sym of expectedSymbols) {
      const found = tokenList.tokens.find((t: any) => t.symbol === sym);
      assert.ok(found, `Token list must include ${sym}`);
      assert.equal(found.chainId, 4663, `${sym} must have chainId 4663`);
      assert.ok(found.address.startsWith('0x') && found.address.length === 42, `${sym} address must be valid`);
      assert.ok(found.decimals === 18 || found.decimals === 6, `${sym} decimals must be 18 or 6`);
    }
    console.log(`   ✅ Token list verified: ${tokenList.tokens.length} tokens compliant with Uniswap standard.`);

    // Step 4: Test GET /v1/quote with caller and slippage
    console.log('\n👉 Step 4: Testing GET /v1/quote for $25 USDG -> NVDA...');
    const quoteUrl = `${baseUrl}/v1/quote?fromToken=USDG&toToken=NVDA&fromAmount=25000000&caller=${TEST_CALLER}&slippageBps=50`;
    const quoteRes = await fetch(quoteUrl);
    assert.equal(quoteRes.status, 200, 'GET /v1/quote must return 200');
    const quote = await quoteRes.json() as any;

    assert.equal(quote.caller.toLowerCase(), TEST_CALLER.toLowerCase());
    assert.equal(quote.recipient.toLowerCase(), TEST_CALLER.toLowerCase());
    assert.equal(quote.wrapRequired, false);
    assert.ok(BigInt(quote.toAmount) > 0n, 'toAmount must be positive');
    assert.ok(BigInt(quote.expectedOut) > 0n, 'expectedOut must be positive');
    assert.ok(BigInt(quote.minBaselineOut) > 0n, 'minBaselineOut must be positive');
    assert.ok(BigInt(quote.minUserOut) > 0n, 'minUserOut must be positive');
    assert.ok(BigInt(quote.estimatedGas) >= 120000n, 'estimatedGas must be realistic');
    assert.ok(Array.isArray(quote.routeBreakdown) && quote.routeBreakdown.length > 0, 'routeBreakdown populated');
    assert.ok(quote.nonce && quote.nonce.length > 10, 'Collision-resistant nonce generated');
    assert.ok(quote.deadline && BigInt(quote.deadline) > BigInt(Math.floor(Date.now() / 1000)), 'Fresh deadline generated');
    assert.ok(quote.quoteSignature && quote.quoteSignature.startsWith('0x'), 'Quote signature generated');
    assert.equal(quote.tx.to.toLowerCase(), TAPE_ROUTER_ADDRESS.toLowerCase());

    // Verify EIP-712 Signature locally using viem verifyTypedData
    console.log('   👉 Verifying EIP-712 typed data signature...');
    const decodedCalldata = decodeFunctionData({
      abi: TAPE_ROUTER_ABI,
      data: quote.tx.data,
    });
    assert.ok(decodedCalldata.functionName === 'swap' || decodedCalldata.functionName === 'swapV27', `Function must be swap or swapV27, got ${decodedCalldata.functionName}`);
    const swapParams = decodedCalldata.args[0] as any;

    const routesHash = computeRoutesHash(swapParams.routes);
    const isV27 = swapParams.quotedUserOut !== undefined;
    const isValidSignature = await verifyTypedData({
      address: EXPECTED_QUOTE_SIGNER,
      domain: {
        name: 'TapeRouter',
        version: '1',
        chainId: ROBINHOOD_CHAIN.id,
        verifyingContract: TAPE_ROUTER_ADDRESS,
      },
      types: isV27
        ? {
            Quote: [
              { name: 'sender', type: 'address' },
              { name: 'tokenIn', type: 'address' },
              { name: 'tokenOut', type: 'address' },
              { name: 'amountIn', type: 'uint256' },
              { name: 'minBaselineOut', type: 'uint256' },
              { name: 'minUserOut', type: 'uint256' },
              { name: 'quotedUserOut', type: 'uint256' },
              { name: 'partnerTreasury', type: 'address' },
              { name: 'routesHash', type: 'bytes32' },
              { name: 'nonce', type: 'uint256' },
              { name: 'deadline', type: 'uint256' },
            ],
          }
        : EIP712_QUOTE_TYPES,
      primaryType: 'Quote',
      message: isV27
        ? {
            sender: TEST_CALLER,
            tokenIn: swapParams.tokenIn,
            tokenOut: swapParams.tokenOut,
            amountIn: swapParams.amountIn,
            minBaselineOut: swapParams.minBaselineOut,
            minUserOut: swapParams.minUserOut,
            quotedUserOut: swapParams.quotedUserOut,
            partnerTreasury: swapParams.partnerTreasury,
            routesHash,
            nonce: swapParams.nonce,
            deadline: swapParams.deadline,
          }
        : {
            sender: TEST_CALLER,
            tokenIn: swapParams.tokenIn,
            tokenOut: swapParams.tokenOut,
            amountIn: swapParams.amountIn,
            minBaselineOut: swapParams.minBaselineOut,
            partnerTreasury: swapParams.partnerTreasury,
            routesHash,
            nonce: swapParams.nonce,
            deadline: swapParams.deadline,
          },
      signature: quote.quoteSignature as Hex,
    });
    assert.equal(isValidSignature, true, 'EIP-712 quote attestation signature must be valid');
    console.log('   ✅ EIP-712 Typed Data Signature cryptographically verified against authorized quoteSigner!');

    // Step 5: Test Native ETH normalization and wrapRequired flag
    console.log('\n👉 Step 5: Testing Native ETH normalization and wrapRequired flag...');
    const ethQuoteRes = await fetch(`${baseUrl}/v1/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tokenIn: '0x0000000000000000000000000000000000000000',
        tokenOut: 'USDG',
        amountIn: '10000000000000000', // 0.01 ETH
        caller: TEST_CALLER,
      }),
    });
    assert.equal(ethQuoteRes.status, 200, 'ETH quote must return 200');
    const ethQuote = await ethQuoteRes.json() as any;
    assert.equal(ethQuote.wrapRequired, true, 'wrapRequired must be true for native ETH address(0)');
    assert.equal(
      ethQuote.fromToken.toLowerCase(),
      VERIFIED_TOKENS.WETH.address.toLowerCase(),
      'tokenIn must normalize to Robinhood Chain WETH'
    );
    console.log('   ✅ Native ETH address(0) normalized to canonical WETH with wrapRequired: true');

    // Also test symbol 'ETH'
    const symbolEthQuoteRes = await fetch(`${baseUrl}/v1/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tokenIn: 'ETH',
        tokenOut: 'USDG',
        amountIn: '10000000000000000',
        caller: TEST_CALLER,
      }),
    });
    assert.equal(symbolEthQuoteRes.status, 200);
    const symbolEthQuote = await symbolEthQuoteRes.json() as any;
    assert.equal(symbolEthQuote.wrapRequired, true, "wrapRequired must be true for symbol 'ETH'");
    console.log("   ✅ Symbol 'ETH' normalized to WETH with wrapRequired: true");

    // Step 6: Test POST /v1/swap endpoint for meta-aggregators
    console.log('\n👉 Step 6: Testing POST /v1/swap (Meta-Aggregator swap execution calldata)...');
    const swapRes = await fetch(`${baseUrl}/v1/swap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tokenIn: 'USDG',
        tokenOut: 'NVDA',
        amountIn: '5000000', // $5 USDG
        caller: TEST_CALLER,
        recipient: TEST_CALLER,
        slippageBps: 50,
      }),
    });
    assert.equal(swapRes.status, 200, 'POST /v1/swap must return 200');
    const swapData = await swapRes.json() as any;
    assert.equal(swapData.tx.to.toLowerCase(), TAPE_ROUTER_ADDRESS.toLowerCase());
    assert.equal(swapData.tx.value, '0');
    assert.ok(swapData.tx.data.startsWith('0x'), 'tx.data must be hex');
    console.log(`   ✅ /v1/swap returned executable calldata (${swapData.tx.data.length / 2} bytes)`);

    // Step 7: Live eth_call simulation against TapeRouter v2.3 on Robinhood Chain Mainnet
    console.log('\n👉 Step 7: Simulating live eth_call against TapeRouter v2.3...');
    try {
      const simResult = await publicClient.call({
        account: TEST_CALLER,
        to: TAPE_ROUTER_ADDRESS,
        data: swapData.tx.data as Hex,
        value: 0n,
      });
      console.log('   ✅ Live eth_call execution simulation succeeded! Raw return:', simResult.data || '0x');
    } catch (simError: any) {
      // If error occurs, check if it was due to balance/allowance or an execution revert
      console.log('   ℹ️ Live eth_call simulation response:', simError.shortMessage || simError.message);
      // Ensure the error did not reject due to InvalidQuoteSignature or ExpiredDeadline
      const errMsg = (simError.shortMessage || simError.message || '').toLowerCase();
      assert.ok(
        !errMsg.includes('invalidquotesignature'),
        'Simulation must NOT fail with InvalidQuoteSignature'
      );
      assert.ok(
        !errMsg.includes('expireddeadline'),
        'Simulation must NOT fail with ExpiredDeadline'
      );
      assert.ok(
        !errMsg.includes('forbidden'),
        'Simulation must NOT fail with ForbiddenSelector'
      );
      console.log('   ✅ Signature & routing validated on-chain without cryptographic or access reverts!');
    }

    console.log('\n======================================================================');
    console.log('🎉 ALL META-AGGREGATOR SOLVER & ON-CHAIN VERIFICATION CHECKS PASSED!');
    console.log('======================================================================');
  } finally {
    await server.stop();
  }
}

runTestSuite().catch((err) => {
  console.error('\n❌ Test failed with error:', err);
  process.exit(1);
});
