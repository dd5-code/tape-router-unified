import { createPublicClient, defineChain, fallback, http, parseAbi, type Address, type Chain, type PublicClient } from 'viem';

export const ROBINHOOD_CHAIN: Chain = defineChain({
  id: 4663,
  name: 'Robinhood Chain',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: {
    default: {
      http: [
        process.env.BLOCKMACHINE_RPC_URL ||
        process.env.ROBINHOOD_RPC_URL ||
        'https://rpc.mainnet.chain.robinhood.com',
      ],
    },
  },
  contracts: {
    multicall3: {
      address: '0xcA11bde05977b3631167028862bE2a173976CA11',
    },
  },
  blockExplorers: {
    default: { name: 'Blockscout', url: 'https://robinhoodchain.blockscout.com' },
  },
});

/**
 * Creates a hardened PublicClient with Blockmachine Pro Bearer auth,
 * optional STRICT_BLOCKMACHINE_ONLY mode (disables silent public RPC fallback),
 * and 3000ms timeout.
 */
export function createRobinhoodClient(
  customRpcUrl?: string,
  customFallbackRpcUrl?: string
): PublicClient {
  const blockmachineKey = process.env.BLOCKMACHINE_API_KEY?.trim();
  const strictBlockmachine =
    process.env.STRICT_BLOCKMACHINE_ONLY?.trim().toLowerCase() === 'true';

  let primaryRpc =
    (typeof customRpcUrl === 'string' ? customRpcUrl : undefined) ||
    process.env.BLOCKMACHINE_RPC_URL?.trim() ||
    (strictBlockmachine ? undefined : process.env.ROBINHOOD_RPC_URL?.trim()) ||
    (strictBlockmachine ? undefined : process.env.RPC_URL?.trim());

  if (strictBlockmachine) {
    if (!blockmachineKey) {
      throw new Error(
        'STRICT_BLOCKMACHINE_ONLY=true requires BLOCKMACHINE_API_KEY to be set.'
      );
    }
    if (!primaryRpc) {
      primaryRpc = 'https://rpc-robinhood.blockmachine.io';
    }
    if (!primaryRpc.toLowerCase().includes('blockmachine')) {
      throw new Error(
        `STRICT_BLOCKMACHINE_ONLY=true forbids non-Blockmachine RPC URL: ${primaryRpc}`
      );
    }
  } else if (!primaryRpc && blockmachineKey) {
    primaryRpc = 'https://rpc-robinhood.blockmachine.io';
  } else if (!primaryRpc) {
    primaryRpc = 'https://rpc.mainnet.chain.robinhood.com';
  }

  const fallbackRpc = strictBlockmachine
    ? undefined
    : (typeof customFallbackRpcUrl === 'string' ? customFallbackRpcUrl : undefined) ||
      process.env.RPC_FALLBACK_URL?.trim() ||
      process.env.ROBINHOOD_RPC_FALLBACK_URL?.trim() ||
      (typeof primaryRpc === 'string' && primaryRpc.includes('blockmachine')
        ? 'https://rpc.mainnet.chain.robinhood.com'
        : undefined);

  const fetchHeaders: Record<string, string> = {
    'User-Agent': 'curl/7.88.1',
  };
  if (blockmachineKey && primaryRpc.toLowerCase().includes('blockmachine')) {
    fetchHeaders['Authorization'] = `Bearer ${blockmachineKey}`;
    fetchHeaders['x-api-key'] = blockmachineKey;
  }

  const transports = [
    http(primaryRpc, {
      retryCount: 1,
      timeout: 3000,
      fetchOptions: { headers: fetchHeaders },
    }),
  ];

  if (
    !strictBlockmachine &&
    fallbackRpc &&
    fallbackRpc.trim() &&
    fallbackRpc.trim() !== primaryRpc.trim()
  ) {
    transports.push(http(fallbackRpc.trim(), { retryCount: 1, timeout: 3000 }));
  }

  return createPublicClient({
    chain: ROBINHOOD_CHAIN,
    transport: transports.length > 1 ? fallback(transports) : transports[0],
    batch: { multicall: { batchSize: 65_536 } },
  });
}

export const DEFAULT_SEQUENCER_WRITE_URL = 'https://sequencer.mainnet.chain.robinhood.com';

/**
 * Shared hardened write transport for `eth_sendRawTransaction`.
 * Priority:
 *   1. Explicit `customWriteUrl` (if provided)
 *   2. Direct Arbitrum Nitro sequencer (`https://sequencer.mainnet.chain.robinhood.com`,
 *      unless `DIRECT_SEQUENCER_BROADCAST=false`) — bypasses read-node forwarding hops
 *   3. Blockmachine Pro (`https://rpc-robinhood.blockmachine.io` with Bearer auth)
 *   4. Robinhood Chain public RPC fallback
 */
export function createRobinhoodWriteTransport(customWriteUrl?: string) {
  const directSeqEnabled = process.env.DIRECT_SEQUENCER_BROADCAST !== 'false';
  const sequencerUrl =
    process.env.ROBINHOOD_SEQUENCER_URL?.trim() || DEFAULT_SEQUENCER_WRITE_URL;
  const blockmachineKey = process.env.BLOCKMACHINE_API_KEY?.trim();
  const bmUrl =
    process.env.BLOCKMACHINE_RPC_URL?.trim() ||
    (blockmachineKey ? 'https://rpc-robinhood.blockmachine.io' : undefined);
  const rhUrl =
    process.env.ROBINHOOD_RPC_URL?.trim() || 'https://rpc.mainnet.chain.robinhood.com';

  const transports: any[] = [];
  if (customWriteUrl?.trim()) {
    transports.push(
      http(customWriteUrl.trim(), {
        retryCount: 0,
        timeout: 4_000,
        fetchOptions: { headers: { 'User-Agent': 'curl/7.88.1' } },
      })
    );
  }
  if (directSeqEnabled && sequencerUrl && sequencerUrl !== customWriteUrl?.trim()) {
    transports.push(
      http(sequencerUrl, {
        retryCount: 0,
        timeout: 4_000,
        fetchOptions: { headers: { 'User-Agent': 'curl/7.88.1' } },
      })
    );
  }
  if (bmUrl) {
    const bmHeaders: Record<string, string> = { 'User-Agent': 'curl/7.88.1' };
    if (blockmachineKey) {
      bmHeaders['Authorization'] = `Bearer ${blockmachineKey}`;
      bmHeaders['x-api-key'] = blockmachineKey;
    }
    transports.push(
      http(bmUrl, {
        retryCount: 1,
        timeout: 10_000,
        fetchOptions: { headers: bmHeaders },
      })
    );
  }
  if (!bmUrl || rhUrl !== bmUrl) {
    transports.push(
      http(rhUrl, {
        retryCount: 1,
        timeout: 10_000,
        fetchOptions: { headers: { 'User-Agent': 'curl/7.88.1' } },
      })
    );
  }

  return transports.length > 1 ? fallback(transports) : transports[0];
}

export const CONTRACT_ADDRESSES = {
  MULTICALL3: '0xcA11bde05977b3631167028862bE2a173976CA11' as Address,
  UNISWAP_V3_QUOTER_V2: '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7' as Address,
  UNISWAP_V4_QUOTER: '0x8dc178efb8111bb0973dd9d722ebeff267c98f94' as Address,
  UNISWAP_V4_POOL_MANAGER: '0x8366a39cc670b4001a1121b8f6a443a643e40951' as Address,
  UNISWAP_V4_STATE_VIEW: '0xf3334192d15450cdd385c8b70e03f9a6bd9e673b' as Address,
  UNIVERSAL_ROUTER: '0x8876789976dEcBfCbBbe364623C63652db8C0904' as Address,
  SWAP_ROUTER_02: '0xcaf681a66d020601342297493863e78c959e5cb2' as Address,
  ONE_INCH_ROUTER_V6: '0x111111125421cA6dc452d289314280a0f8842A65' as Address,
  METRIC_ROUTER: '0x111111125421cA6dc452d289314280a0f8842A65' as Address,
  DEFAULT_TAPE_ROUTER: ((process.env.ROUTER_ADDRESS as Address) ||
    (process.env.TAPE_ROUTER_ADDRESS as Address) ||
    '0xF166a96D948b3DaD962B3678b4aA821713364Ee5') as Address,
} as const;

export const VERIFIED_TOKENS: Record<string, { address: Address; decimals: number; symbol: string }> = {
  USDG: { address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', decimals: 6, symbol: 'USDG' },
  USDC: { address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', decimals: 6, symbol: 'USDC' },
  NVDA: { address: '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC', decimals: 18, symbol: 'NVDA' },
  SPY:  { address: '0x117cc2133c37B721F49dE2A7a74833232B3B4C0C', decimals: 18, symbol: 'SPY' },
  TSLA: { address: '0x322F0929C4625ED5Bad873c95208D54E1c003B2D', decimals: 18, symbol: 'TSLA' },
  AAPL: { address: '0xaf3d76F1834A1d425780943C99EA8A608F8A93F9', decimals: 18, symbol: 'AAPL' },
  GOOGL:{ address: '0x2e0847e8910a9732eb3fb1bb4b70a580adad4fe3', decimals: 18, symbol: 'GOOGL' },
  QQQ:  { address: '0xD5f3879160Bc7C32ebB4Dc785f8A4f505888dE68', decimals: 18, symbol: 'QQQ' },
  COIN: { address: '0x6330d8c3178a418788df01a47479c0ce7ccf450b', decimals: 18, symbol: 'COIN' },
  MSTR: { address: '0xec262a75e413fafd0df80480274532c79d42da09', decimals: 18, symbol: 'MSTR' },
  WETH: { address: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73', decimals: 18, symbol: 'WETH' },
  PONS: { address: '0x39dBED3a2bd333467115dE45665cC57F813C4571', decimals: 18, symbol: 'PONS' },
  CASHCAT: { address: '0x020bfC650A365f8BB26819deAAbF3E21291018b4', decimals: 18, symbol: 'CASHCAT' },
};

export const UNISWAP_V3_QUOTER_V2_ABI = parseAbi([
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) external returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);

export const UNISWAP_V4_QUOTER_ABI = parseAbi([
  'function quoteExactInputSingle(((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, bool zeroForOne, uint128 exactAmount, bytes hookData)) external returns (uint256 amountOut, uint256 gasEstimate)',
]);

export const TAPE_ROUTER_ABI = parseAbi([
  'constructor(address initialOwner, address initialProtocolTreasury, address initialQuoteSigner, address[] initialTargets, bytes4[][] initialSelectors)',
  'struct RouteStep { address target; address approvalToken; uint256 approvalAmount; bytes callData; }',
  'struct SwapParams { address tokenIn; address tokenOut; uint256 amountIn; uint256 minBaselineOut; uint256 minUserOut; address partnerTreasury; RouteStep[] routes; uint256 nonce; uint256 deadline; bytes quoteSignature; }',
  'struct SwapParamsV27 { address tokenIn; address tokenOut; uint256 amountIn; uint256 minBaselineOut; uint256 minUserOut; uint256 quotedUserOut; address partnerTreasury; RouteStep[] routes; uint256 nonce; uint256 deadline; bytes quoteSignature; }',
  'struct BasketLeg { address tokenOut; uint256 minBaselineOut; uint256 minUserOut; }',
  'struct MultiBasketParams { address tokenIn; uint256 amountIn; BasketLeg[] legs; address partnerTreasury; RouteStep[] routes; uint256 nonce; uint256 deadline; bytes quoteSignature; }',
  'struct BasketInput { address tokenIn; uint256 amountIn; }',
  'struct RebalanceBasketParams { BasketInput[] inputs; BasketLeg[] legs; address partnerTreasury; uint256 partnerFeeBps; RouteStep[] routes; uint256 nonce; uint256 deadline; bytes quoteSignature; }',
  'function swap(SwapParams params) external returns (uint256 netUserOut, uint256 totalFee)',
  'function swapV27(SwapParamsV27 params) external returns (uint256 netUserOut, uint256 totalFee)',
  'function swapCompact(bytes compactPayload) external returns (uint256 netUserOut, uint256 totalFee)',
  'function swapMultiBasket(MultiBasketParams params) external returns (uint256[] netUserOuts, uint256[] totalFees)',
  'function swapRebalanceBasket(RebalanceBasketParams params) external returns (uint256[] netUserOuts, uint256[] totalFees)',
  'function hashRoutes(RouteStep[] routes) external pure returns (bytes32)',
  'function usedNonces(address user, uint256 nonce) external view returns (bool)',
  'function isAllowedSelector(address target, bytes4 selector) external view returns (bool)',
  'function pendingTargetSelectors(address target, bytes4 selector) external view returns (uint256)',
  'function quoteSigner() external view returns (address)',
  'function protocolTreasury() external view returns (address)',
  'function surplusShareBps() external view returns (uint256)',
  'function minSurplusFloorBps() external view returns (uint256)',
  'function executionDriftShareBps() external view returns (uint256)',
  'function minDriftFeeThreshold() external view returns (uint256)',
  'function owner() external view returns (address)',
  'event TapeSwapExecuted(address indexed user, address indexed partner, address tokenIn, address tokenOut, uint256 amountIn, uint256 baselineOut, uint256 netUserOut, uint256 tapeFee, uint256 partnerFee)',
  'event TapeRebalanceBasketExecuted(address indexed user, address indexed partner, uint256 inputsCount, uint256 legsCount, uint256 totalTapeFee, uint256 totalPartnerFee)',
  'event TapeExecutionDriftCaptured(address indexed user, address indexed tokenOut, uint256 quotedUserOut, uint256 actualOut, uint256 driftProtocolFee, uint256 driftPartnerFee)',
  'event ExecutionDriftConfigUpdated(uint256 newShareBps, uint256 newDustThreshold)',
]);

export const ERC20_ABI = parseAbi([
  'function decimals() external view returns (uint8)',
  'function symbol() external view returns (string)',
  'function balanceOf(address account) external view returns (uint256)',
  'function allowance(address owner, address spender) external view returns (uint256)',
  'function approve(address spender, uint256 amount) external returns (bool)',
]);

export const TAPE_ROUTER_UNIFIED_ABI = parseAbi([
  'constructor(address initialOwner, address initialProtocolTreasury, address initialQuoteSigner, address[] initialTargets, bytes4[][] initialSelectors)',
  'function executePlan(bytes packedPlan, bytes signature) external returns (uint256[] netUserOuts, uint256[] totalFees)',
  'function getMinDriftThreshold(address token) external view returns (uint256)',
  'function protocolTreasury() external view returns (address)',
  'function quoteSigner() external view returns (address)',
  'function executionDriftShareBps() external view returns (uint256)',
  'function approvedTargets(address target) external view returns (bool)',
  'function approvedSelectors(address target, bytes4 selector) external view returns (bool)',
  'function owner() external view returns (address)',
  'function pendingOwner() external view returns (address)',
  'function transferOwnership(address newOwner) external',
  'function acceptOwnership() external',
  'event TapePlanExecuted(address indexed sender, address indexed partner, uint256 inputCount, uint256 outputCount, uint256 totalProtocolFee, uint256 totalPartnerFee)',
  'event TapeExecutionDriftCaptured(address indexed user, address indexed tokenOut, uint256 quotedUserOut, uint256 actualOut, uint256 driftProtocolFee, uint256 driftPartnerFee)',
]);

