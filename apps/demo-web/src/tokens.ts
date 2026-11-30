export interface Token {
  symbol: string;
  name: string;
  decimals: number;
  address: string;
  priceUsd: number;
  category: 'quote' | 'stock';
  logoColor: string;
}

export interface BasketPreset {
  id: string;
  name: string;
  description: string;
  icon: string;
  allocations: { symbol: string; weightBps: number }[];
}

export const TOKENS: Token[] = [
  // Quote Tokens
  {
    symbol: 'USDG',
    name: 'Global Dollar',
    decimals: 6,
    address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
    priceUsd: 1.00,
    category: 'quote',
    logoColor: 'from-blue-600 to-cyan-500',
  },
  {
    symbol: 'USDC',
    name: 'USD Coin',
    decimals: 6,
    address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
    priceUsd: 1.00,
    category: 'quote',
    logoColor: 'from-blue-500 to-indigo-600',
  },
  {
    symbol: 'WETH',
    name: 'Wrapped Ether',
    decimals: 18,
    address: '0x0BD7d308F8E1639Fab988dF18a8011f41eAcAd73',
    priceUsd: 3120.00,
    category: 'quote',
    logoColor: 'from-purple-500 to-blue-500',
  },
  {
    symbol: 'cbBTC',
    name: 'Coinbase Wrapped BTC',
    decimals: 8,
    address: '0xcec185eb182c47d1ba1efc84e6959e18cd620be4',
    priceUsd: 92500.00,
    category: 'quote',
    logoColor: 'from-amber-500 to-yellow-600',
  },

  // Tokenized Equities & ETFs on Robinhood Chain
  {
    symbol: 'NVDA',
    name: 'NVIDIA Corp',
    decimals: 18,
    address: '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC',
    priceUsd: 150.38,
    category: 'stock',
    logoColor: 'from-emerald-500 to-green-600',
  },
  {
    symbol: 'SPY',
    name: 'SPDR S&P 500 ETF Trust',
    decimals: 18,
    address: '0x117cc2133c37B721F49dE2A7a74833232B3B4C0C',
    priceUsd: 726.60,
    category: 'stock',
    logoColor: 'from-red-500 to-orange-500',
  },
  {
    symbol: 'TSLA',
    name: 'Tesla Inc',
    decimals: 18,
    address: '0x322F0929C4625ED5Bad873c95208D54E1c003B2D',
    priceUsd: 380.43,
    category: 'stock',
    logoColor: 'from-red-600 to-rose-700',
  },
  {
    symbol: 'AAPL',
    name: 'Apple Inc',
    decimals: 18,
    address: '0xaf3d76F1834A1d425780943C99EA8A608F8A93F9',
    priceUsd: 350.48,
    category: 'stock',
    logoColor: 'from-slate-400 to-slate-600',
  },
  {
    symbol: 'QQQ',
    name: 'Invesco QQQ Trust',
    decimals: 18,
    address: '0xD5f3879160Bc7C32ebB4Dc785f8A4f505888dE68',
    priceUsd: 657.33,
    category: 'stock',
    logoColor: 'from-indigo-500 to-blue-600',
  },
  {
    symbol: 'MSFT',
    name: 'Microsoft Corp',
    decimals: 18,
    address: '0xe93237c50d904957cf27e7b1133b510c669c2e0b',
    priceUsd: 425.80,
    category: 'stock',
    logoColor: 'from-cyan-500 to-blue-600',
  },
  {
    symbol: 'AMZN',
    name: 'Amazon.com Inc',
    decimals: 18,
    address: '0x12f190a9f9d7d37a250758b26824b97ce941bf54',
    priceUsd: 210.50,
    category: 'stock',
    logoColor: 'from-amber-400 to-orange-500',
  },
  {
    symbol: 'META',
    name: 'Meta Platforms Inc',
    decimals: 18,
    address: '0xc0d6457c16cc70d6790dd43521c899c87ce02f35',
    priceUsd: 585.20,
    category: 'stock',
    logoColor: 'from-blue-600 to-indigo-700',
  },
  {
    symbol: 'COIN',
    name: 'Coinbase Global Inc',
    decimals: 18,
    address: '0x6330d8c3178a418788df01a47479c0ce7ccf450b',
    priceUsd: 113.14,
    category: 'stock',
    logoColor: 'from-blue-600 to-cyan-500',
  },
  {
    symbol: 'MSTR',
    name: 'MicroStrategy Inc',
    decimals: 18,
    address: '0xec262a75e413fafd0df80480274532c79d42da09',
    priceUsd: 89.46,
    category: 'stock',
    logoColor: 'from-orange-500 to-amber-600',
  },
  {
    symbol: 'AMD',
    name: 'Advanced Micro Devices',
    decimals: 18,
    address: '0x86923f96303d656e4aa86d9d42d1e57ad2023fdc',
    priceUsd: 138.90,
    category: 'stock',
    logoColor: 'from-teal-500 to-emerald-600',
  },
  {
    symbol: 'GOOGL',
    name: 'Alphabet Inc',
    decimals: 18,
    address: '0x2e0847e8910a9732eb3fb1bb4b70a580adad4fe3',
    priceUsd: 178.40,
    category: 'stock',
    logoColor: 'from-rose-500 to-pink-600',
  },
  {
    symbol: 'MU',
    name: 'Micron Technology Inc',
    decimals: 18,
    address: '0xff080c8ce2e5feadaca0da81314ae59d232d4afd',
    priceUsd: 104.20,
    category: 'stock',
    logoColor: 'from-violet-500 to-purple-600',
  },
  {
    symbol: 'TSM',
    name: 'Taiwan Semiconductor',
    decimals: 18,
    address: '0x58ffe4a942d3885baa22d7520691f611ef09e7aa',
    priceUsd: 185.60,
    category: 'stock',
    logoColor: 'from-sky-500 to-blue-600',
  },
  {
    symbol: 'HIMS',
    name: 'Hims & Hers Health Inc',
    decimals: 18,
    address: '0xccee82fe024c36fa15e1005ede3e9e4787e23d09',
    priceUsd: 28.40,
    category: 'stock',
    logoColor: 'from-pink-400 to-rose-500',
  },
  {
    symbol: 'PLTR',
    name: 'Palantir Technologies',
    decimals: 18,
    address: '0x894e1ec2d74ffe5aef8dc8a9e84686accb964f2a',
    priceUsd: 64.50,
    category: 'stock',
    logoColor: 'from-indigo-600 to-slate-800',
  },
  {
    symbol: 'INTC',
    name: 'Intel Corp',
    decimals: 18,
    address: '0xc72b96e0e48ecd4dc75e1e45396e26300bc39681',
    priceUsd: 24.80,
    category: 'stock',
    logoColor: 'from-blue-400 to-cyan-600',
  },
];

export const BASKET_PRESETS: BasketPreset[] = [
  {
    id: 'mag7',
    name: 'Magnificent 7',
    description: 'Tech giants driving global AI computing & consumer platforms',
    icon: '⚡',
    allocations: [
      { symbol: 'NVDA', weightBps: 2000 },
      { symbol: 'AAPL', weightBps: 2000 },
      { symbol: 'MSFT', weightBps: 1500 },
      { symbol: 'AMZN', weightBps: 1500 },
      { symbol: 'META', weightBps: 1000 },
      { symbol: 'GOOGL', weightBps: 1000 },
      { symbol: 'TSLA', weightBps: 1000 },
    ],
  },
  {
    id: 'ai-semis',
    name: 'AI Hardware & Semis',
    description: 'Leading chipmakers & foundries building AI infrastructure',
    icon: '🤖',
    allocations: [
      { symbol: 'NVDA', weightBps: 3500 },
      { symbol: 'AMD', weightBps: 2500 },
      { symbol: 'TSM', weightBps: 2000 },
      { symbol: 'MU', weightBps: 2000 },
    ],
  },
  {
    id: 'core-index',
    name: 'Broad Market Core',
    description: 'S&P 500 and Nasdaq-100 ETF index backbone (SPY + QQQ)',
    icon: '📈',
    allocations: [
      { symbol: 'SPY', weightBps: 5000 },
      { symbol: 'QQQ', weightBps: 5000 },
    ],
  },
  {
    id: 'crypto-growth',
    name: 'Crypto & High Beta',
    description: 'High-momentum digital asset proxies & data intelligence',
    icon: '🚀',
    allocations: [
      { symbol: 'COIN', weightBps: 3500 },
      { symbol: 'MSTR', weightBps: 3500 },
      { symbol: 'PLTR', weightBps: 3000 },
    ],
  },
];
