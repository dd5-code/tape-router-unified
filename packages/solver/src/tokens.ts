import { getAddress, isAddress, type Address, type PublicClient } from 'viem';
import { ERC20_ABI } from './config.js';

export interface TokenInfo {
  address: Address;
  symbol: string;
  name: string;
  decimals: number;
  category: 'quote' | 'stock' | 'meme' | 'ecosystem';
  tier?: 'core' | 'ecosystem';
  logoURI?: string;
}

export const NATIVE_ETH_ADDRESS: Address = '0x0000000000000000000000000000000000000000';
export const NATIVE_ETH_SENTINEL: Address = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
export const ROBINHOOD_WETH_ADDRESS: Address = '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73';
export const CANONICAL_WETH_ADDRESS: Address = ROBINHOOD_WETH_ADDRESS;
export const OP_STACK_WETH_ALIAS: Address = '0x4200000000000000000000000000000000000006';

/**
 * Canonical Intermediate Hubs for multi-hop bridge routing on Robinhood Chain
 */
export const INTERMEDIATE_HUBS = {
  WETH: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73' as Address,
  USDG: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168' as Address,
  NVDA: '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC' as Address,
  HIMS: '0xCceE82fE024c36fA15E1005edE3E9e4787e23D09' as Address,
  SPY:  '0x117cc2133c37B721F49dE2A7a74833232B3B4C0C' as Address,
  TSLA: '0x322F0929c4625eD5bAd873c95208D54E1c003B2D' as Address,
  MSTR: '0xec262a75e413fAfD0dF80480274532C79D42da09' as Address,
  AAPL: '0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9' as Address,
  COIN: '0x6330D8C3178a418788dF01a47479c0ce7CCF450b' as Address,
} as const;

export function isNativeEth(token: string): boolean {
  if (!token) return false;
  const upper = token.trim().toUpperCase();
  if (upper === 'ETH') return true;
  const lower = token.trim().toLowerCase();
  return (
    lower === NATIVE_ETH_ADDRESS.toLowerCase() ||
    lower === NATIVE_ETH_SENTINEL.toLowerCase() ||
    lower === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' ||
    lower === OP_STACK_WETH_ALIAS.toLowerCase()
  );
}

export const ROBINHOOD_CHAIN_TOKENS: Record<string, TokenInfo> = {
  // Quote Assets
  USDG: {
    address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
    symbol: 'USDG',
    name: 'Global Dollar',
    decimals: 6,
    category: 'quote',
    logoURI: 'https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/ethereum/assets/0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168/logo.png',
  },
  USDC: {
    address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
    symbol: 'USDC',
    name: 'USD Coin',
    decimals: 6,
    category: 'quote',
    logoURI: 'https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/ethereum/assets/0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48/logo.png',
  },
  WETH: {
    address: ROBINHOOD_WETH_ADDRESS,
    symbol: 'WETH',
    name: 'Wrapped Ether',
    decimals: 18,
    category: 'quote',
    logoURI: 'https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/ethereum/assets/0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2/logo.png',
  },
  CBBTC: {
    address: '0xCEC185eB182c47d1bA1EFc84e6959e18cd620Be4',
    symbol: 'cbBTC',
    name: 'Coinbase Wrapped BTC',
    decimals: 8,
    category: 'quote',
    logoURI: 'https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/ethereum/assets/0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf/logo.png',
  },

  // Tokenized Equities & ETFs on Robinhood Chain
  NVDA: {
    address: '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC',
    symbol: 'NVDA',
    name: 'NVIDIA Corp',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/nvidia.png',
  },
  SPY: {
    address: '0x117cc2133c37B721F49dE2A7a74833232B3B4C0C',
    symbol: 'SPY',
    name: 'SPDR S&P 500 ETF Trust',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/spy.png',
  },
  TSLA: {
    address: '0x322F0929c4625eD5bAd873c95208D54E1c003b2d',
    symbol: 'TSLA',
    name: 'Tesla Inc',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/tesla.png',
  },
  AAPL: {
    address: '0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9',
    symbol: 'AAPL',
    name: 'Apple Inc',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/apple.png',
  },
  QQQ: {
    address: '0xD5f3879160bc7c32ebb4dC785F8a4F505888de68',
    symbol: 'QQQ',
    name: 'Invesco QQQ Trust',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/qqq.png',
  },
  MSFT: {
    address: '0xE93237c50D904957cf27e7B1133B510C669C2e0B',
    symbol: 'MSFT',
    name: 'Microsoft Corp',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/msft.png',
  },
  AMZN: {
    address: '0x12f190a9F9d7D37a250758b26824B97CE941bF54',
    symbol: 'AMZN',
    name: 'Amazon.com Inc',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/amzn.png',
  },
  META: {
    address: '0xc0D6457C16Cc70d6790Dd43521C899C87ce02f35',
    symbol: 'META',
    name: 'Meta Platforms Inc',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/meta.png',
  },
  COIN: {
    address: '0x6330D8C3178a418788dF01a47479c0ce7CCF450b',
    symbol: 'COIN',
    name: 'Coinbase Global Inc',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/coinbase.png',
  },
  MSTR: {
    address: '0xec262a75e413fAfD0dF80480274532C79D42da09',
    symbol: 'MSTR',
    name: 'MicroStrategy Inc',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/mstr.png',
  },
  AMD: {
    address: '0x86923f96303D656E4aa86D9d42D1e57ad2023fdC',
    symbol: 'AMD',
    name: 'Advanced Micro Devices Inc',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/amd.png',
  },
  GOOGL: {
    address: '0x2e0847E8910a9732eB3fb1bb4b70a580ADAD4FE3',
    symbol: 'GOOGL',
    name: 'Alphabet Inc',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/googl.png',
  },
  MU: {
    address: '0xfF080c8ce2E5feadaCa0Da81314Ae59D232d4afD',
    symbol: 'MU',
    name: 'Micron Technology Inc',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/micron.png',
  },
  TSM: {
    address: '0x58FfE4a942d3885bAa22D7520691F611EF09e7AA',
    symbol: 'TSM',
    name: 'Taiwan Semiconductor',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/tsmc.png',
  },
  HIMS: {
    address: '0xCceE82fE024c36fA15E1005edE3E9e4787e23D09',
    symbol: 'HIMS',
    name: 'Hims & Hers Health Inc',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/hims.png',
  },
  PLTR: {
    address: '0x894E1EC2D74FFE5AEF8Dc8A9e84686acCB964F2A',
    symbol: 'PLTR',
    name: 'Palantir Technologies Inc',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/palantir.png',
  },
  INTC: {
    address: '0xc72b96e0E48ecd4DC75E1e45396e26300BC39681',
    symbol: 'INTC',
    name: 'Intel Corp',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/intel.png',
  },
  PONS: {
    address: '0x39dBED3a2bd333467115dE45665cC57F813C4571',
    symbol: 'PONS',
    name: 'Pons',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/pons.png',
  },
  CASHCAT: {
    address: '0x020bfC650A365f8BB26819deAAbF3E21291018b4',
    symbol: 'CASHCAT',
    name: 'Cash Cat',
    decimals: 18,
    category: 'stock',
    logoURI: 'https://assets.coingecko.com/coins/images/279/small/cashcat.png',
  },
};

// In-memory cache for dynamically resolved custom ERC-20 tokens
export const dynamicTokenCache = new Map<string, TokenInfo>();

export function registerDynamicToken(token: TokenInfo): void {
  const normalizedAddr = token.address.toLowerCase();
  dynamicTokenCache.set(normalizedAddr, {
    ...token,
    tier: token.tier || 'ecosystem',
  });
  if (token.symbol) {
    dynamicTokenCache.set(token.symbol.toUpperCase(), {
      ...token,
      tier: token.tier || 'ecosystem',
    });
  }
}

export function getDiscoveredTokens(): TokenInfo[] {
  const seen = new Set<string>();
  const list: TokenInfo[] = [];
  for (const t of dynamicTokenCache.values()) {
    const lower = t.address.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      list.push(t);
    }
  }
  return list;
}

/**
 * Dynamically resolves any token symbol or ERC-20 address against the full registry or on-chain
 */
export async function resolveToken(
  tokenInput: string,
  client?: PublicClient
): Promise<TokenInfo> {
  const trimmed = tokenInput.trim();

  // Check for native ETH or canonical WETH
  if (isNativeEth(trimmed) || trimmed.toLowerCase() === CANONICAL_WETH_ADDRESS.toLowerCase()) {
    return {
      ...ROBINHOOD_CHAIN_TOKENS.WETH,
      tier: 'core',
    };
  }

  const upper = trimmed.toUpperCase();

  // 1. Check known registry by symbol
  if (ROBINHOOD_CHAIN_TOKENS[upper]) {
    const isCore = CORE_RWA_SYMBOLS.has(upper);
    return {
      ...ROBINHOOD_CHAIN_TOKENS[upper],
      tier: isCore ? 'core' : 'ecosystem',
    };
  }

  // 2. Check known registry by address
  for (const token of Object.values(ROBINHOOD_CHAIN_TOKENS)) {
    if (token.address.toLowerCase() === trimmed.toLowerCase()) {
      const isCore = CORE_RWA_SYMBOLS.has(token.symbol.toUpperCase());
      return {
        ...token,
        tier: isCore ? 'core' : 'ecosystem',
      };
    }
  }

  // 3. Check dynamic cache (by address or symbol)
  const cached = dynamicTokenCache.get(trimmed.toLowerCase()) || dynamicTokenCache.get(upper);
  if (cached) {
    return cached;
  }

  // 4. If it's a valid address, query on-chain via Blockmachine Pro / Robinhood client
  if (isAddress(trimmed)) {
    const address = getAddress(trimmed);
    const activeClient = client || (await import('./config.js')).createRobinhoodClient();

    let symbol = trimmed.slice(0, 6);
    let decimals = 18;
    let name = 'Ecosystem Token';

    try {
      const [onChainSymbol, onChainDecimals] = await Promise.all([
        activeClient.readContract({
          address,
          abi: ERC20_ABI,
          functionName: 'symbol',
        }).catch(() => trimmed.slice(0, 6)),
        activeClient.readContract({
          address,
          abi: ERC20_ABI,
          functionName: 'decimals',
        }).catch(() => 18),
      ]);
      symbol = String(onChainSymbol || trimmed.slice(0, 6));
      decimals = Number(onChainDecimals ?? 18);
      name = `${symbol} Token`;
    } catch {
      // Fallback
    }

    const info: TokenInfo = {
      address,
      symbol,
      name,
      decimals,
      category: 'ecosystem',
      tier: 'ecosystem',
    };
    registerDynamicToken(info);
    return info;
  }

  throw new Error(`Unrecognized token symbol or invalid address: "${tokenInput}"`);
}

export const CORE_RWA_SYMBOLS = new Set([
  'NVDA',
  'TSLA',
  'SPY',
  'MSTR',
  'AAPL',
  'GOOGL',
  'MU',
  'COIN',
  'USDG',
  'WETH',
  'QQQ',
  'MSFT',
  'AMZN',
  'META',
  'AMD',
  'TSM',
  'PLTR',
  'INTC',
]);

/**
 * Generates a standard Uniswap-compatible Token List JSON for Robinhood Chain RWAs and Ecosystem Tokens
 */
export function getUniswapTokenList(chainId = 4663) {
  const seen = new Set<string>();
  const tokens: Array<{
    chainId: number;
    address: Address;
    name: string;
    symbol: string;
    decimals: number;
    logoURI?: string;
    tier: 'core' | 'ecosystem';
  }> = [];

  // 1. Add 18 Core RWAs & Base Assets (tier: "core")
  for (const sym of CORE_RWA_SYMBOLS) {
    const t = ROBINHOOD_CHAIN_TOKENS[sym];
    if (t) {
      seen.add(t.address.toLowerCase());
      tokens.push({
        chainId,
        address: t.address,
        name: t.name,
        symbol: t.symbol,
        decimals: t.decimals,
        logoURI: t.logoURI,
        tier: 'core',
      });
    }
  }

  // 2. Add static ecosystem tokens (HIMS, PONS, CASHCAT, etc.) (tier: "ecosystem")
  for (const t of Object.values(ROBINHOOD_CHAIN_TOKENS)) {
    const lower = t.address.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      tokens.push({
        chainId,
        address: t.address,
        name: t.name,
        symbol: t.symbol,
        decimals: t.decimals,
        logoURI: t.logoURI,
        tier: 'ecosystem',
      });
    }
  }

  // 3. Add permissionlessly discovered active tokens (tier: "ecosystem")
  for (const t of getDiscoveredTokens()) {
    const lower = t.address.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      tokens.push({
        chainId,
        address: t.address,
        name: t.name,
        symbol: t.symbol,
        decimals: t.decimals,
        logoURI: t.logoURI,
        tier: 'ecosystem',
      });
    }
  }

  return {
    name: 'Tape Finance Robinhood Chain Token List',
    timestamp: new Date().toISOString(),
    version: {
      major: 2,
      minor: 0,
      patch: 0,
    },
    keywords: ['tape', 'robinhood', 'rwa', 'equities', 'uniswap', 'defi', 'permissionless'],
    tokens,
  };
}
