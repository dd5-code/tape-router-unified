import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { SolverServer } from '../src/server.js';
import { ROBINHOOD_CHAIN, VERIFIED_TOKENS, TAPE_ROUTER_ABI } from '../src/config.js';
import type { QuoteRequest, QuoteResponse } from '../src/types.js';

const ANVIL_PORT = 8560;
const SERVER_PORT = 3100;
const ANVIL_RPC = `http://127.0.0.1:${ANVIL_PORT}`;

const USER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const USER_ACCOUNT = privateKeyToAccount(USER_PK);

const QUOTE_SIGNER_PK = '0xa11ce00000000000000000000000000000000000000000000000000000000001' as Hex;
const QUOTE_SIGNER_ACCOUNT = privateKeyToAccount(QUOTE_SIGNER_PK);

const PROTOCOL_TREASURY = '0x90F79bf6EB2c4f870365E785982E1f101E93b906' as Address;
const PARTNER_TREASURY = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' as Address;
const POOL_MANAGER_WHALE = '0x8366a39cc670b4001a1121b8f6a443a643e40951' as Address;

const USDG = VERIFIED_TOKENS.USDG.address;
const NVDA = VERIFIED_TOKENS.NVDA.address;

const ERC20_ABI = parseAbi([
  'function balanceOf(address account) external view returns (uint256)',
  'function transfer(address recipient, uint256 amount) external returns (bool)',
  'function approve(address spender, uint256 amount) external returns (bool)',
]);

function readArtifact(filePath: string): { abi: any; bytecode: Hex } {
  const fullPath = path.resolve(process.cwd(), filePath);
  const raw = fs.readFileSync(fullPath, 'utf-8');
  const parsed = JSON.parse(raw);
  return {
    abi: parsed.abi,
    bytecode: (parsed.bytecode?.object || parsed.bytecode) as Hex,
  };
}

async function startAnvilFork(): Promise<ChildProcess> {
  console.log(`📡 Spawning Anvil fork on port ${ANVIL_PORT}...`);
  const anvil = spawn('/home/antigravity/.foundry/bin/anvil', [
    '--fork-url',
    'https://rpc.mainnet.chain.robinhood.com',
    '--port',
    String(ANVIL_PORT),
    '--hardfork',
    'cancun',
    '--chain-id',
    '4663',
  ]);

  // Wait until Anvil prints listening
  await new Promise<void>((resolve, reject) => {
    anvil.stdout.on('data', (chunk) => {
      const msg = chunk.toString();
      if (msg.includes('Listening on')) {
        console.log(`✅ Anvil forked Robinhood Chain at: ${ANVIL_RPC}`);
        resolve();
      }
    });
    anvil.stderr.on('data', (err) => {
      console.error('Anvil error:', err.toString());
    });
    anvil.on('error', reject);
  });

  return anvil;
}

async function main() {
  console.log('🏛️  TAPE FINANCE v2 — SOLVER INTEGRATION TEST SUITE');
  console.log('======================================================================');

  let anvil: ChildProcess | undefined;
  let solverServer: SolverServer | undefined;

  try {
    // 1. Start Anvil fork
    anvil = await startAnvilFork();

    // 2. Viem clients
    const publicClient = createPublicClient({
      chain: { ...ROBINHOOD_CHAIN, rpcUrls: { default: { http: [ANVIL_RPC] } } },
      transport: http(ANVIL_RPC),
    });

    const walletClient = createWalletClient({
      account: USER_ACCOUNT,
      chain: { ...ROBINHOOD_CHAIN, rpcUrls: { default: { http: [ANVIL_RPC] } } },
      transport: http(ANVIL_RPC),
    });

    const chainId = await publicClient.getChainId();
    console.log(`🔗 Connected to Forked Chain ID: ${chainId}`);

    // 3. Deploy MockDexVenues for Uniswap v4 & v3 split execution
    console.log('🏛️ Deploying Mock DEX venues (Uniswap v4 & v3)...');
    const venueArtifact = readArtifact('out/MockDexVenue.sol/MockDexVenue.json');

    // Venue 1 (v4): rate ~6.645 NVDA per 1000 USDG
    const v4Hash = await walletClient.deployContract({
      abi: venueArtifact.abi,
      bytecode: venueArtifact.bytecode,
      args: [USDG, NVDA, 6645000000000000000n, 1000000000n],
    });
    const v4Receipt = await publicClient.waitForTransactionReceipt({ hash: v4Hash });
    const venueV4Address = v4Receipt.contractAddress!;

    // Venue 2 (v3): rate ~6.615 NVDA per 1000 USDG
    const v3Hash = await walletClient.deployContract({
      abi: venueArtifact.abi,
      bytecode: venueArtifact.bytecode,
      args: [USDG, NVDA, 6615000000000000000n, 1000000000n],
    });
    const v3Receipt = await publicClient.waitForTransactionReceipt({ hash: v3Hash });
    const venueV3Address = v3Receipt.contractAddress!;

    console.log(`   • Venue v4 deployed at: ${venueV4Address}`);
    console.log(`   • Venue v3 deployed at: ${venueV3Address}`);

    // 4. Deploy TapeRouter.sol with immediate deploy-time target selector allowlist & mandatory quote signer
    console.log('🚀 Deploying TapeRouter.sol to fork...');
    const routerArtifact = readArtifact('out/TapeRouter.sol/TapeRouter.json');
    const routerDeployHash = await walletClient.deployContract({
      abi: routerArtifact.abi,
      bytecode: routerArtifact.bytecode,
      args: [
        USER_ACCOUNT.address,
        PROTOCOL_TREASURY,
        QUOTE_SIGNER_ACCOUNT.address,
        [venueV4Address, venueV3Address],
        [['0x73d84e42'], ['0x73d84e42']],
      ],
    });
    const routerDeployReceipt = await publicClient.waitForTransactionReceipt({ hash: routerDeployHash });
    const tapeRouterAddress = routerDeployReceipt.contractAddress!;
    console.log(`🏛️ TapeRouter deployed at: ${tapeRouterAddress}`);
    console.log('✅ Venue selectors allowlisted in TapeRouter at block 0 via constructor');
    console.log(`✅ Authorized Quote Signer set to: ${QUOTE_SIGNER_ACCOUNT.address}`);

    // 5b. Approve PARTNER_TREASURY for 50/50 fee split
    const appHash = await walletClient.writeContract({
      address: tapeRouterAddress,
      abi: routerArtifact.abi,
      functionName: 'setApprovedPartner',
      args: [PARTNER_TREASURY, true],
    });
    await publicClient.waitForTransactionReceipt({ hash: appHash });
    console.log('✅ Partner Treasury approved in TapeRouter');

    // 6. Fund test accounts from live PoolManager whale
    console.log('💰 Impersonating live PoolManager to fund user and venues...');
    await publicClient.request({
      method: 'anvil_impersonateAccount' as any,
      params: [POOL_MANAGER_WHALE],
    });

    const SWAP_AMOUNT_USDG = 50_000_000_000n; // 50,000 USDG (6 decimals)
    const VENUE_LIQUIDITY_NVDA = 500_000_000_000_000_000_000n; // 500 NVDA (18 decimals)

    // Fund user with 50,000 USDG
    await walletClient.writeContract({
      account: POOL_MANAGER_WHALE,
      address: USDG,
      abi: ERC20_ABI,
      functionName: 'transfer',
      args: [USER_ACCOUNT.address, SWAP_AMOUNT_USDG],
    });

    // Fund venues with NVDA output liquidity
    await walletClient.writeContract({
      account: POOL_MANAGER_WHALE,
      address: NVDA,
      abi: ERC20_ABI,
      functionName: 'transfer',
      args: [venueV4Address, VENUE_LIQUIDITY_NVDA],
    });
    await walletClient.writeContract({
      account: POOL_MANAGER_WHALE,
      address: NVDA,
      abi: ERC20_ABI,
      functionName: 'transfer',
      args: [venueV3Address, VENUE_LIQUIDITY_NVDA],
    });

    const userInitialUSDG = await publicClient.readContract({
      address: USDG,
      abi: ERC20_ABI,
      functionName: 'balanceOf',
      args: [USER_ACCOUNT.address],
    });
    console.log(`💵 User funded with: ${Number(userInitialUSDG) / 1e6} USDG`);

    // 7. Start Solver Server (connect quoter to live Robinhood Chain RPC)
    console.log('\n⚡ Starting Tape Finance Solver API server...');
    const liveRpc = process.env.ROBINHOOD_RPC_URL || 'https://rpc.mainnet.chain.robinhood.com';
    solverServer = new SolverServer(liveRpc, tapeRouterAddress);
    await solverServer.start(SERVER_PORT);

    // 8. Test GET /v1/health
    const healthRes = await fetch(`http://127.0.0.1:${SERVER_PORT}/v1/health`);
    const health = await healthRes.json() as any;
    console.log('🩺 Health Check:', health);
    if (health.status !== 'ok' || health.chainId !== 4663) {
      throw new Error(`Health check failed: ${JSON.stringify(health)}`);
    }

    // 9. Test POST /v1/quote for $50,000 USDG -> NVDA via HTTP API
    console.log('\n📊 Requesting Quote via HTTP: POST /v1/quote ($50,000 USDG -> NVDA)...');
    const quotePayload: QuoteRequest = {
      tokenIn: USDG,
      tokenOut: NVDA,
      amountIn: SWAP_AMOUNT_USDG.toString(),
      slippageBps: 50, // 0.5%
      userAddress: USER_ACCOUNT.address,
      partnerTreasury: PARTNER_TREASURY,
    };

    const quoteRes = await fetch(`http://127.0.0.1:${SERVER_PORT}/v1/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(quotePayload),
    });
    if (!quoteRes.ok) {
      const errText = await quoteRes.text();
      throw new Error(`Quote HTTP request failed (${quoteRes.status}): ${errText}`);
    }
    const quote = await quoteRes.json() as QuoteResponse;

    // Map targets to our deployed mock venues for fork execution
    const splitV4Amount = (SWAP_AMOUNT_USDG * 60n) / 100n;
    const splitV3Amount = SWAP_AMOUNT_USDG - splitV4Amount;

    const grossOut = BigInt(quote.grossOut);
    const outV4 = (grossOut * 60n) / 100n;
    const outV3 = grossOut - outV4;

    const { encodeFunctionData } = await import('viem');
    const callDataV4 = encodeFunctionData({
      abi: venueArtifact.abi,
      functionName: 'executeSwap',
      args: [USDG, NVDA, splitV4Amount, outV4, tapeRouterAddress],
    });
    const callDataV3 = encodeFunctionData({
      abi: venueArtifact.abi,
      functionName: 'executeSwap',
      args: [USDG, NVDA, splitV3Amount, outV3, tapeRouterAddress],
    });

    const mappedRoutes = [
      {
        target: venueV4Address,
        approvalToken: USDG,
        approvalAmount: splitV4Amount,
        callData: callDataV4,
      },
      {
        target: venueV3Address,
        approvalToken: USDG,
        approvalAmount: splitV3Amount,
        callData: callDataV3,
      },
    ];

    // Build the ready-to-execute swap params with mapped fork venues
    const currentBlock = await publicClient.getBlock();
    const deadline = currentBlock.timestamp + 3600n;
    const nonce = 1n;

    // Compute routesHash via contract
    const routesHash = await publicClient.readContract({
      address: tapeRouterAddress,
      abi: TAPE_ROUTER_ABI,
      functionName: 'hashRoutes',
      args: [mappedRoutes],
    });

    const quoteSignature = await QUOTE_SIGNER_ACCOUNT.signTypedData({
      domain: {
        name: 'TapeRouter',
        version: '1',
        chainId: 4663,
        verifyingContract: tapeRouterAddress,
      },
      types: {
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
      },
      primaryType: 'Quote',
      message: {
        sender: USER_ACCOUNT.address,
        tokenIn: USDG,
        tokenOut: NVDA,
        amountIn: SWAP_AMOUNT_USDG,
        minBaselineOut: BigInt(quote.baselineOut),
        partnerTreasury: PARTNER_TREASURY,
        routesHash,
        nonce,
        deadline,
      },
    });

    const forkSwapCalldata = (await import('../src/encoder.js')).encodeTapeRouterSwap({
      tokenIn: USDG,
      tokenOut: NVDA,
      amountIn: SWAP_AMOUNT_USDG,
      minBaselineOut: BigInt(quote.baselineOut),
      minUserOut: BigInt(quote.baselineOut),
      partnerTreasury: PARTNER_TREASURY,
      routes: mappedRoutes,
      nonce,
      deadline,
      quoteSignature,
    });

    console.log('✅ Quote Received:');
    console.log(`   • Route Split:       ${quote.routeSplit}`);
    console.log(`   • Baseline Output:   ${Number(quote.baselineOut) / 1e18} NVDA`);
    console.log(`   • Gross Output:      ${Number(quote.grossOut) / 1e18} NVDA`);
    console.log(`   • Net User Output:   ${Number(quote.netUserOut) / 1e18} NVDA`);
    console.log(`   • Gross Savings:     +${quote.grossSavingsBps} bps`);
    console.log(`   • Net User Savings:  +${quote.netSavingsBps} bps`);
    console.log(`   • Total Protocol Fee:${Number(quote.totalFee) / 1e18} NVDA`);
    console.log(`   • Partner Kickback:  ${Number(quote.partnerFee) / 1e18} NVDA (50%)`);
    console.log(`   • Tape Revenue:      ${Number(quote.tapeFee) / 1e18} NVDA (50%)`);
    console.log(`   • Execution Time:    ${quote.executionTimeMs} ms`);

    // Verify mathematical invariants
    if (BigInt(quote.grossOut) <= BigInt(quote.baselineOut)) {
      throw new Error('Invariant Violation: Gross output must beat baseline');
    }
    if (BigInt(quote.netUserOut) <= BigInt(quote.baselineOut)) {
      throw new Error('Invariant Violation: User net output must beat baseline');
    }
    if (BigInt(quote.totalFee) === 0n && quote.grossSavingsBps >= 8) {
      throw new Error('Invariant Violation: >=8 bps improvement must monetize fee');
    }

    // 10. Execute on-chain transaction through TapeRouter.sol
    console.log('\n⚡ Submitting transaction to TapeRouter.sol on forked Robinhood Chain...');

    // Approve USDG
    const approveHash = await walletClient.writeContract({
      address: USDG,
      abi: ERC20_ABI,
      functionName: 'approve',
      args: [tapeRouterAddress, SWAP_AMOUNT_USDG],
    });
    await publicClient.waitForTransactionReceipt({ hash: approveHash });
    console.log('✅ Approved USDG to TapeRouter');

    // Execute swap using returned calldata
    const swapTxHash = await walletClient.sendTransaction({
      to: tapeRouterAddress,
      data: forkSwapCalldata,
      value: 0n,
    });
    console.log(`📡 Swap transaction sent: ${swapTxHash}`);

    const swapReceipt = await publicClient.waitForTransactionReceipt({ hash: swapTxHash });
    console.log(`✅ Swap confirmed in block ${swapReceipt.blockNumber}! Status: ${swapReceipt.status}`);

    if (swapReceipt.status !== 'success') {
      throw new Error('Swap transaction reverted on-chain!');
    }

    // 11. Assert balance changes
    const userNVDA = await publicClient.readContract({
      address: NVDA,
      abi: ERC20_ABI,
      functionName: 'balanceOf',
      args: [USER_ACCOUNT.address],
    });
    const partnerNVDA = await publicClient.readContract({
      address: NVDA,
      abi: ERC20_ABI,
      functionName: 'balanceOf',
      args: [PARTNER_TREASURY],
    });
    const protocolNVDA = await publicClient.readContract({
      address: NVDA,
      abi: ERC20_ABI,
      functionName: 'balanceOf',
      args: [PROTOCOL_TREASURY],
    });
    const userRemainingUSDG = await publicClient.readContract({
      address: USDG,
      abi: ERC20_ABI,
      functionName: 'balanceOf',
      args: [USER_ACCOUNT.address],
    });

    console.log('\n📊 Final Balance Verifications:');
    console.log(`   • User Received NVDA:     ${Number(userNVDA) / 1e18} NVDA`);
    console.log(`   • Partner Treasury NVDA:  ${Number(partnerNVDA) / 1e18} NVDA`);
    console.log(`   • Protocol Treasury NVDA: ${Number(protocolNVDA) / 1e18} NVDA`);
    console.log(`   • User Remaining USDG:    ${Number(userRemainingUSDG) / 1e6} USDG`);

    if (userNVDA < BigInt(quote.baselineOut)) {
      throw new Error('Verification Failure: User did not receive baseline output!');
    }
    if (userRemainingUSDG !== 0n) {
      throw new Error('Verification Failure: User USDG was not deducted correctly!');
    }
    if (partnerNVDA === 0n || protocolNVDA === 0n) {
      throw new Error('Verification Failure: Treasury did not receive fee shares!');
    }

    console.log('\n🎉 ALL INTEGRATION CHECKS PASSED WITH ZERO REVERTS!');
    console.log('======================================================================');
  } finally {
    if (solverServer) {
      await solverServer.stop();
      console.log('🛑 Solver HTTP server stopped.');
    }
    if (anvil) {
      anvil.kill('SIGINT');
      console.log('🛑 Anvil fork process stopped.');
    }
  }
}

main().catch((err) => {
  console.error('❌ Test failed with error:', err);
  process.exit(1);
});
