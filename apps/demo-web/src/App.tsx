import React, { useState, useEffect } from 'react';
import {
  TrendingUp,
  ArrowDownUp,
  ShieldCheck,
  Zap,
  Award,
  ChevronDown,
  ChevronUp,
  Sparkles,
  DollarSign,
  CheckCircle2,
  Lock,
  RefreshCw,
  Activity,
  AlertTriangle,
  Layers,
  Wallet,
  ExternalLink,
} from 'lucide-react';
import {
  createWalletClient,
  custom,
  formatUnits,
  parseUnits,
  maxUint256,
  parseAbi,
  type Address,
  type Hex,
} from 'viem';
import { TOKENS, type Token } from './tokens';
import { TapeLogo } from './components/TapeLogo';
import { MarketRegimeBadge } from './components/MarketRegimeBadge';
import { BasketSwap } from './components/BasketSwap';
import {
  getLiveQuote,
  type LiveQuoteResult,
  publicClient,
  ERC20_ABI,
  ROBINHOOD_CHAIN_PARAMS,
} from './liveQuoter';

export interface ChainConfig {
  id: number;
  name: string;
  rpcUrl: string;
  explorerUrl: string;
  routerAddress: string;
  isTestnet: boolean;
}

export const NETWORKS: Record<number, ChainConfig> = {
  4663: {
    id: 4663,
    name: 'Robinhood Chain Mainnet',
    rpcUrl: 'https://rpc.mainnet.chain.robinhood.com',
    explorerUrl: 'https://robinhoodchain.blockscout.com',
    routerAddress: '0x8c59Fc62a1bfE47919c4032D9e3B9f781a7fc053',
    isTestnet: false,
  },
  46630: {
    id: 46630,
    name: 'Robinhood Chain Testnet',
    rpcUrl: 'https://rpc.testnet.chain.robinhood.com',
    explorerUrl: 'https://explorer.testnet.chain.robinhood.com',
    routerAddress: '0x717f9B124B5eC658D20349A1F4594191d84E7eC2',
    isTestnet: true,
  },
};

export function App() {
  const [tradeMode, setTradeMode] = useState<'direct' | 'basket'>('direct');
  const [selectedChainId, setSelectedChainId] = useState<number>(4663); // Default to Mainnet (4663)
  const [isLiveMode, setIsLiveMode] = useState<boolean>(true); // Option A: Live Mainnet Swaps by default
  const [walletAddress, setWalletAddress] = useState<string | null>(null);
  const [walletChainId, setWalletChainId] = useState<number | null>(null);
  const [isConnecting, setIsConnecting] = useState<boolean>(false);
  const [userBalance, setUserBalance] = useState<number>(0);
  const [realAllowance, setRealAllowance] = useState<number>(0);
  const [txError, setTxError] = useState<string>('');
  const [routerUSDGBalance, setRouterUSDGBalance] = useState<bigint>(0n);
  const [isRescuing, setIsRescuing] = useState<boolean>(false);
  const [rescueTxHash, setRescueTxHash] = useState<string>('');
  const [rescueError, setRescueError] = useState<string>('');

  const [tokenIn, setTokenIn] = useState<Token>(TOKENS[0]); // USDG
  const [tokenOut, setTokenOut] = useState<Token>(TOKENS[3]); // NVDA
  const [amountInStr, setAmountInStr] = useState<string>('20'); // Default $20 for test swaps
  const [slippageBps, setSlippageBps] = useState<number>(50);
  const [allowHighImpact, setAllowHighImpact] = useState<boolean>(false);
  const [partnerTreasury, setPartnerTreasury] = useState<string>(() => {
    if (typeof window !== 'undefined' && window.location) {
      const params = new URLSearchParams(window.location.search);
      const urlPartner =
        params.get('partner') ||
        params.get('partnerTreasury') ||
        params.get('referrer') ||
        params.get('affiliate');
      if (urlPartner && /^0x[a-fA-F0-9]{40}$/.test(urlPartner.trim())) {
        return urlPartner.trim();
      }
    }
    return '0x0000000000000000000000000000000000000000';
  });
  const [showPartnerConfig, setShowPartnerConfig] = useState<boolean>(false);

  // Live on-chain quote state
  const [quote, setQuote] = useState<LiveQuoteResult | null>(null);
  const [isLoadingQuote, setIsLoadingQuote] = useState<boolean>(false);

  // Allowance & Swap States
  const [simulatedAllowance, setSimulatedAllowance] = useState<number>(0);
  const [isApproving, setIsApproving] = useState<boolean>(false);
  const [isSwapping, setIsSwapping] = useState<boolean>(false);
  const [swapExecuted, setSwapExecuted] = useState<boolean>(false);
  const [txHash, setTxHash] = useState<string>('');

  const currentChain = NETWORKS[selectedChainId];
  const amountIn = parseFloat(amountInStr) || 0;
  const notionalUsd = amountIn * tokenIn.priceUsd;
  
  // In live mode, use real on-chain allowance; in sim mode, use simulated
  const effectiveAllowance = isLiveMode && walletAddress ? realAllowance : simulatedAllowance;
  const allowance = effectiveAllowance;
  const needsApproval = allowance < amountIn;

  // Real-time on-chain Multicall3 Quoter Hook
  useEffect(() => {
    let isCancelled = false;

    async function fetchQuote() {
      if (amountIn <= 0) {
        setQuote(null);
        return;
      }

      setIsLoadingQuote(true);
      try {
        const liveRes = await getLiveQuote({
          tokenInAddress: tokenIn.address,
          tokenOutAddress: tokenOut.address,
          amountInTokens: amountIn,
          tokenInDecimals: tokenIn.decimals,
          tokenOutDecimals: tokenOut.decimals,
          slippageBps,
          partnerTreasury,
        });

        if (!isCancelled) {
          setQuote(liveRes);
        }
      } catch {
        // Fallback gracefully if network glitch
      } finally {
        if (!isCancelled) {
          setIsLoadingQuote(false);
        }
      }
    }

    const timer = setTimeout(fetchQuote, 100);
    return () => {
      isCancelled = true;
      clearTimeout(timer);
    };
  }, [amountIn, tokenIn, tokenOut, slippageBps, partnerTreasury]);

  // Check wallet connection on load
  useEffect(() => {
    if (typeof window !== 'undefined' && window.ethereum) {
      window.ethereum
        .request({ method: 'eth_accounts' })
        .then((accounts: string[]) => {
          if (accounts && accounts.length > 0) {
            setWalletAddress(accounts[0]);
          }
        })
        .catch(() => {});

      window.ethereum
        .request({ method: 'eth_chainId' })
        .then((chainIdHex: string) => {
          setWalletChainId(parseInt(chainIdHex, 16));
        })
        .catch(() => {});

      const handleAccountsChanged = (accounts: string[]) => {
        setWalletAddress(accounts.length > 0 ? accounts[0] : null);
      };
      const handleChainChanged = (chainIdHex: string) => {
        setWalletChainId(parseInt(chainIdHex, 16));
      };

      window.ethereum.on?.('accountsChanged', handleAccountsChanged);
      window.ethereum.on?.('chainChanged', handleChainChanged);

      return () => {
        window.ethereum.removeListener?.('accountsChanged', handleAccountsChanged);
        window.ethereum.removeListener?.('chainChanged', handleChainChanged);
      };
    }
  }, []);

  // Read real on-chain balance and allowance when wallet is connected
  const refreshWalletState = async () => {
    if (!walletAddress || !isLiveMode) return;
    try {
      const [bal, allow] = await Promise.all([
        publicClient.readContract({
          address: tokenIn.address as Address,
          abi: ERC20_ABI,
          functionName: 'balanceOf',
          args: [walletAddress as Address],
        }),
        publicClient.readContract({
          address: tokenIn.address as Address,
          abi: ERC20_ABI,
          functionName: 'allowance',
          args: [walletAddress as Address, currentChain.routerAddress as Address],
        }),
      ]);

      setUserBalance(Number(formatUnits(bal, tokenIn.decimals)));
      setRealAllowance(Number(formatUnits(allow, tokenIn.decimals)));
    } catch (err) {
      console.warn('Error reading on-chain balance/allowance:', err);
    }
  };

  const checkRouterUSDGBalance = async () => {
    try {
      const bal = await publicClient.readContract({
        address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168' as Address,
        abi: ERC20_ABI,
        functionName: 'balanceOf',
        args: [activeNetwork.routerAddress as Address],
      });
      setRouterUSDGBalance(bal);
    } catch (err) {
      console.warn('Error reading router USDG balance:', err);
    }
  };

  useEffect(() => {
    refreshWalletState();
    checkRouterUSDGBalance();
    const interval = setInterval(() => {
      refreshWalletState();
      checkRouterUSDGBalance();
    }, 4000);
    return () => clearInterval(interval);
  }, [walletAddress, isLiveMode, tokenIn, currentChain.routerAddress]);

  // Connect MetaMask
  const connectWallet = async () => {
    if (typeof window === 'undefined' || !window.ethereum) {
      alert('MetaMask or Web3 wallet not detected in your browser.');
      return;
    }
    setIsConnecting(true);
    setTxError('');
    try {
      const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
      if (accounts && accounts.length > 0) {
        setWalletAddress(accounts[0]);
        await switchChainToRobinhood();
      }
    } catch (err: any) {
      setTxError(err.message || 'Wallet connection rejected');
    } finally {
      setIsConnecting(false);
    }
  };

  // Switch to Robinhood Chain (ID 4663)
  const switchChainToRobinhood = async () => {
    if (!window.ethereum) return;
    try {
      await window.ethereum.request({
        method: 'wallet_switchEthereumChain',
        params: [{ chainId: '0x1237' }],
      });
      setWalletChainId(4663);
    } catch (switchError: any) {
      if (switchError.code === 4902) {
        try {
          await window.ethereum.request({
            method: 'wallet_addEthereumChain',
            params: [ROBINHOOD_CHAIN_PARAMS],
          });
          setWalletChainId(4663);
        } catch (addError) {
          console.error('Failed to add Robinhood Chain:', addError);
        }
      }
    }
  };

  // Step 1: Approve ERC-20 Allowance
  const handleApprove = async () => {
    setTxError('');
    setIsApproving(true);

    if (isLiveMode && walletAddress && window.ethereum) {
      try {
        if (walletChainId !== 4663) {
          await switchChainToRobinhood();
        }

        const walletClient = createWalletClient({
          account: walletAddress as Address,
          transport: custom(window.ethereum),
        });

        // Request approval for max amount (standard DEX practice)
        const approveHash = await walletClient.writeContract({
          address: tokenIn.address as Address,
          abi: ERC20_ABI,
          functionName: 'approve',
          args: [currentChain.routerAddress as Address, maxUint256],
        });

        await publicClient.waitForTransactionReceipt({ hash: approveHash });
        await refreshWalletState();
      } catch (err: any) {
        console.error('Approval failed:', err);
        setTxError(err.shortMessage || err.message || 'Approval rejected by user');
      } finally {
        setIsApproving(false);
      }
    } else {
      // Safe Simulation fallback
      setTimeout(() => {
        setSimulatedAllowance(amountIn * 10);
        setIsApproving(false);
      }, 600);
    }
  };

  // Step 2: Execute Guaranteed Tape Swap
  const handleSwap = async () => {
    setTxError('');
    setIsSwapping(true);
    setSwapExecuted(false);

    if (isLiveMode && walletAddress && window.ethereum && quote) {
      try {
        if (walletChainId !== 4663) {
          await switchChainToRobinhood();
        }

        const walletClient = createWalletClient({
          account: walletAddress as Address,
          transport: custom(window.ethereum),
        });

        // Send transaction to TapeRouter.sol with generated calldata
        const hash = await walletClient.sendTransaction({
          to: currentChain.routerAddress as Address,
          data: quote.calldata,
          value: 0n,
        });

        await publicClient.waitForTransactionReceipt({ hash });
        setTxHash(hash);
        setSwapExecuted(true);
        await refreshWalletState();
      } catch (err: any) {
        console.error('Swap failed:', err);
        setTxError(err.shortMessage || err.message || 'Swap transaction failed or rejected');
      } finally {
        setIsSwapping(false);
      }
    } else {
      // Safe Simulation fallback
      setTimeout(() => {
        setIsSwapping(false);
        setSwapExecuted(true);
        setTxHash('0x' + Array.from({ length: 64 }, () => Math.floor(Math.random() * 16).toString(16)).join(''));
      }, 1000);
    }
  };

  const handleRescueTokens = async () => {
    setRescueError('');
    setIsRescuing(true);
    setRescueTxHash('');

    if (walletAddress && window.ethereum) {
      try {
        if (walletChainId !== 4663) {
          await switchChainToRobinhood();
        }

        const walletClient = createWalletClient({
          account: walletAddress as Address,
          transport: custom(window.ethereum),
        });

        const hash = await walletClient.writeContract({
          address: activeNetwork.routerAddress as Address,
          abi: parseAbi([
            'function rescueTokens(address token, address to, uint256 amount) external',
          ]),
          functionName: 'rescueTokens',
          args: [
            '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168' as Address,
            walletAddress as Address,
            routerUSDGBalance > 0n ? routerUSDGBalance : 10_000_000n,
          ],
        });

        setRescueTxHash(hash);
        await publicClient.waitForTransactionReceipt({ hash });
        await checkRouterUSDGBalance();
        await refreshWalletState();
      } catch (err: any) {
        console.error('Rescue tokens failed:', err);
        setRescueError(err.shortMessage || err.message || 'Rescue transaction rejected');
      } finally {
        setIsRescuing(false);
      }
    }
  };

  const resetAllowance = () => {
    setSimulatedAllowance(0);
    setSwapExecuted(false);
    setTxHash('');
    setTxError('');
  };

  return (
    <div className="min-h-screen bg-[#060B19] text-slate-100 flex flex-col antialiased">
      {/* Top Banner: Tape Brand Header & Network Switcher */}
      <header className="border-b border-[#142347] bg-[#091124]/90 backdrop-blur sticky top-0 z-50 px-6 py-3.5">
        <div className="max-w-7xl mx-auto flex items-center justify-between">
          <TapeLogo />

          <div className="flex items-center space-x-3">
            {/* Mode Selector: Live vs Simulation */}
            <div className="flex items-center space-x-1 bg-[#0D1833] border border-[#1C325E] p-1 rounded-xl text-xs">
              <button
                onClick={() => setIsLiveMode(true)}
                className={`px-3 py-1.5 rounded-lg font-medium transition-all flex items-center space-x-1.5 ${
                  isLiveMode
                    ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Zap className="w-3 h-3 text-emerald-400" />
                <span>Live Mode</span>
              </button>
              <button
                onClick={() => setIsLiveMode(false)}
                className={`px-3 py-1.5 rounded-lg font-medium transition-all flex items-center space-x-1.5 ${
                  !isLiveMode
                    ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/40 shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <span>🧪 Sim</span>
              </button>
            </div>

            {/* Network Selector */}
            <div className="hidden sm:flex items-center space-x-1 bg-[#0D1833] border border-[#1C325E] p-1 rounded-xl text-xs">
              <button
                onClick={() => setSelectedChainId(4663)}
                className={`px-3 py-1.5 rounded-lg font-medium transition-all flex items-center space-x-1.5 ${
                  selectedChainId === 4663
                    ? 'bg-[#00E5FF]/20 text-[#00E5FF] border border-[#00E5FF]/40 shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <span className="w-2 h-2 rounded-full bg-[#00E5FF] shadow-[0_0_8px_#00E5FF]"></span>
                <span>Mainnet (4663)</span>
              </button>
              <button
                onClick={() => setSelectedChainId(46630)}
                className={`px-3 py-1.5 rounded-lg font-medium transition-all flex items-center space-x-1.5 ${
                  selectedChainId === 46630
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40 shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <span className="w-2 h-2 rounded-full bg-amber-400"></span>
                <span>Testnet (46630)</span>
              </button>
            </div>

            {/* Connect Wallet / Account Badge */}
            {walletAddress ? (
              <button
                onClick={switchChainToRobinhood}
                title="Click to ensure connected to Robinhood Chain"
                className="flex items-center space-x-2 bg-[#101E3D] hover:bg-[#16274D] border border-[#1E3666] px-3 py-1.5 rounded-xl text-xs font-mono text-slate-200 transition-colors shadow-sm"
              >
                <span className={`w-2 h-2 rounded-full ${walletChainId === 4663 ? 'bg-emerald-400 shadow-[0_0_6px_#10B981]' : 'bg-amber-400'}`}></span>
                <span>{walletAddress.slice(0, 6)}...{walletAddress.slice(-4)}</span>
                {walletChainId !== 4663 && (
                  <span className="text-[10px] bg-amber-500/20 text-amber-300 px-1 rounded">Switch Network</span>
                )}
              </button>
            ) : (
              <button
                onClick={connectWallet}
                disabled={isConnecting}
                className="flex items-center space-x-1.5 bg-[#00E5FF] hover:bg-[#00F0FF] text-black font-semibold px-3 py-1.5 rounded-xl text-xs transition-all shadow-[0_0_12px_rgba(0,229,255,0.3)] active:scale-95 disabled:opacity-60"
              >
                <Wallet className="w-3.5 h-3.5 text-black" />
                <span>{isConnecting ? 'Connecting...' : 'Connect Wallet'}</span>
              </button>
            )}

            {/* Live NYSE/NASDAQ Market Session Regime Badge */}
            <MarketRegimeBadge />

            {/* Live On-Chain RPC Status */}
            <div className="hidden lg:flex text-xs bg-[#00E5FF]/10 border border-[#00E5FF]/30 text-[#00E5FF] px-3 py-1.5 rounded-lg font-mono items-center space-x-1.5 shadow-[0_0_15px_rgba(0,229,255,0.15)]">
              <Activity className="w-3.5 h-3.5 text-[#00E5FF] animate-pulse" />
              <span>Live Rails: Multicall3 {quote ? `(${quote.roundTripMs}ms)` : ''}</span>
            </div>
          </div>
        </div>
      </header>

      {/* Main Content Area */}
      <main className="flex-1 max-w-7xl mx-auto w-full px-4 sm:px-6 py-8 grid grid-cols-1 lg:grid-cols-12 gap-8">
        
        {/* Admin Rescue Banner for Trapped USDG */}
        {routerUSDGBalance > 0n && (
          <div className="lg:col-span-12 p-4 rounded-2xl border bg-gradient-to-r from-amber-500/10 via-[#0B1733] to-[#00E5FF]/10 border-amber-500/30 flex flex-col md:flex-row items-center justify-between gap-4 shadow-xl shadow-amber-500/5">
            <div className="flex items-start space-x-3.5">
              <div className="p-2.5 rounded-xl bg-amber-500/20 text-amber-300 border border-amber-500/30 mt-0.5">
                <ShieldCheck className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center space-x-2">
                  <span className="text-sm font-bold text-white tracking-wide">Protocol Admin Action</span>
                  <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 font-semibold border border-amber-500/40">
                    {(Number(routerUSDGBalance) / 1e6).toFixed(2)} USDG Trapped
                  </span>
                </div>
                <p className="text-xs text-slate-300 mt-1">
                  Residual tokens held in TapeRouter (<code className="font-mono text-[#00E5FF]">{activeNetwork.routerAddress.slice(0, 6)}...{activeNetwork.routerAddress.slice(-4)}</code>).
                  {walletAddress?.toLowerCase() === '0xc4fdfb0a8e6bb67ff80aff5de7def3eb40ef175b'.toLowerCase() ? (
                    <span className="text-emerald-400 font-medium"> Connected wallet is verified contract owner.</span>
                  ) : (
                    <span className="text-slate-400"> Connect contract owner (0xc4fd...175b) to release funds.</span>
                  )}
                </p>
                {rescueTxHash && (
                  <div className="mt-2 text-xs font-mono text-emerald-400 flex items-center space-x-1.5">
                    <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                    <span>Successfully Rescued! Tx: </span>
                    <a
                      href={`https://robinhoodchain.blockscout.com/tx/${rescueTxHash}`}
                      target="_blank"
                      rel="noreferrer"
                      className="underline hover:text-white flex items-center space-x-1"
                    >
                      <span>{rescueTxHash.slice(0, 10)}...{rescueTxHash.slice(-8)}</span>
                      <ExternalLink className="w-3 h-3 inline" />
                    </a>
                  </div>
                )}
                {rescueError && (
                  <p className="mt-1.5 text-xs text-rose-400 font-mono">{rescueError}</p>
                )}
              </div>
            </div>

            {walletAddress?.toLowerCase() === '0xc4fdfb0a8e6bb67ff80aff5de7def3eb40ef175b'.toLowerCase() ? (
              <button
                onClick={handleRescueTokens}
                disabled={isRescuing}
                className="w-full md:w-auto px-5 py-3 rounded-xl font-bold text-xs bg-gradient-to-r from-amber-400 via-amber-300 to-amber-400 hover:from-amber-300 hover:to-amber-200 text-black shadow-lg shadow-amber-500/25 active:scale-95 transition-all flex items-center justify-center space-x-2 disabled:opacity-60 cursor-pointer whitespace-nowrap"
              >
                <RefreshCw className={`w-4 h-4 ${isRescuing ? 'animate-spin' : ''}`} />
                <span>{isRescuing ? 'Confirming on MetaMask...' : 'Rescue 10.00 USDG to My Wallet'}</span>
              </button>
            ) : (
              <button
                onClick={connectWallet}
                className="w-full md:w-auto px-4 py-2.5 rounded-xl text-xs font-semibold bg-[#12234A] hover:bg-[#1A3366] text-amber-300 border border-amber-500/40 transition-colors whitespace-nowrap"
              >
                Connect Owner Wallet
              </button>
            )}
          </div>
        )}

        {/* Mode Switcher Tabs */}
        <div className="lg:col-span-12 flex items-center justify-between border-b border-[#142347] pb-4">
          <div className="flex space-x-2 bg-[#091124] p-1 rounded-xl border border-[#172A52]">
            <button
              onClick={() => setTradeMode('direct')}
              className={`px-4 py-2 rounded-lg text-xs font-bold transition-all flex items-center space-x-2 ${
                tradeMode === 'direct'
                  ? 'bg-[#00E5FF] text-black shadow-[0_0_12px_rgba(0,229,255,0.4)]'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <ArrowDownUp className="w-3.5 h-3.5" />
              <span>Direct Single Swap</span>
            </button>
            <button
              onClick={() => setTradeMode('basket')}
              className={`px-4 py-2 rounded-lg text-xs font-bold transition-all flex items-center space-x-2 ${
                tradeMode === 'basket'
                  ? 'bg-gradient-to-r from-[#00E5FF] to-blue-500 text-black shadow-[0_0_15px_rgba(0,229,255,0.4)]'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Layers className="w-3.5 h-3.5" />
              <span>1-Click Stock Basket (Portfolio)</span>
              <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
                New v2.2
              </span>
            </button>
          </div>
        </div>

        {tradeMode === 'basket' ? (
          <BasketSwap
            walletAddress={walletAddress}
            walletChainId={walletChainId}
            isLiveMode={isLiveMode}
            switchChainToRobinhood={switchChainToRobinhood}
            connectWallet={connectWallet}
            isConnecting={isConnecting}
            partnerTreasury={partnerTreasury}
          />
        ) : (
          <>
            {/* Left Column: Order Input, Allowance & Partner Config (5 cols) */}
            <section className="lg:col-span-5 space-y-5">
          <div className="bg-[#0B1429] border border-[#172A52] rounded-2xl p-6 shadow-2xl relative overflow-hidden">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-base font-semibold text-white flex items-center space-x-2">
                <ArrowDownUp className="w-4 h-4 text-[#00E5FF]" />
                <span>Trade Order</span>
              </h2>
              <div className="flex space-x-1.5">
                {[10, 20, 50, 100, 500, 5000].map((preset) => (
                  <button
                    key={preset}
                    onClick={() => {
                      setAmountInStr(preset.toString());
                      setSwapExecuted(false);
                    }}
                    className={`px-2 py-1 text-xs font-mono rounded-md border transition-all ${
                      amountIn === preset
                        ? 'bg-[#00E5FF] text-black font-bold border-[#00F0FF] shadow-[0_0_12px_rgba(0,229,255,0.4)]'
                        : 'bg-[#101E3D] text-slate-300 border-[#1E3666] hover:border-[#00E5FF]/50'
                    }`}
                  >
                    ${preset >= 1000 ? `${preset / 1000}k` : preset}
                  </button>
                ))}
              </div>
            </div>

            {/* Input Asset */}
            <div className="bg-[#0F1B38] border border-[#1E3666] rounded-xl p-4 mb-3 hover:border-[#00E5FF]/40 transition-colors">
              <div className="flex justify-between items-center text-xs text-slate-400 mb-2">
                <div className="flex items-center space-x-2">
                  <span>You Pay (Input)</span>
                  {walletAddress && isLiveMode && (
                    <span className="text-slate-400 font-mono text-[11px] bg-[#142347] px-2 py-0.5 rounded border border-[#1E3666]">
                      Bal: <span className="text-slate-200 font-semibold">{userBalance.toFixed(2)}</span> {tokenIn.symbol}
                      {userBalance > 0 && (
                        <button
                          type="button"
                          onClick={() => setAmountInStr(userBalance.toString())}
                          className="ml-1.5 text-[#00E5FF] hover:underline font-bold"
                        >
                          MAX
                        </button>
                      )}
                    </span>
                  )}
                </div>
                <span>Notional: ${notionalUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
              </div>
              <div className="flex items-center justify-between">
                <input
                  type="number"
                  value={amountInStr}
                  onChange={(e) => {
                    setAmountInStr(e.target.value);
                    setSwapExecuted(false);
                  }}
                  placeholder="0.00"
                  className="bg-transparent text-2xl font-mono font-bold text-white outline-none w-2/3"
                />
                <select
                  value={tokenIn.symbol}
                  onChange={(e) => setTokenIn(TOKENS.find((t) => t.symbol === e.target.value) || TOKENS[0])}
                  aria-label="Input Token Selection"
                  className="bg-[#17284F] text-white text-sm font-semibold py-2 px-3 rounded-lg border border-[#233F7C] outline-none cursor-pointer hover:bg-[#1E3666]"
                >
                  {TOKENS.filter((t) => t.category === 'quote').map((t) => (
                    <option key={t.symbol} value={t.symbol}>
                      {t.symbol}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Invert Arrow */}
            <div className="flex justify-center -my-1 relative z-10">
              <div className="w-8 h-8 rounded-full bg-[#132347] border border-[#233F7C] flex items-center justify-center text-[#00E5FF] shadow-md shadow-[#00E5FF]/10">
                <TrendingUp className="w-4 h-4" />
              </div>
            </div>

            {/* Output Asset */}
            <div className="bg-[#0F1B38] border border-[#1E3666] rounded-xl p-4 mt-1 hover:border-[#00E5FF]/40 transition-colors">
              <div className="flex justify-between items-center text-xs text-slate-400 mb-2">
                <span>You Receive (Output)</span>
                <span>Spot Ref: ${quote ? quote.spotPriceUsd.toFixed(2) : tokenOut.priceUsd.toFixed(2)}</span>
              </div>
              <div className="flex items-center justify-between">
                <div className={`text-2xl font-mono font-bold text-[#00E5FF] ${isLoadingQuote ? 'opacity-50 animate-pulse' : ''}`}>
                  {quote ? quote.netUserOutToken.toFixed(4) : '0.0000'}
                </div>
                <select
                  value={tokenOut.symbol}
                  onChange={(e) => setTokenOut(TOKENS.find((t) => t.symbol === e.target.value) || TOKENS[3])}
                  aria-label="Output Token Selection"
                  className="bg-[#17284F] text-white text-sm font-semibold py-2 px-3 rounded-lg border border-[#233F7C] outline-none cursor-pointer hover:bg-[#1E3666]"
                >
                  {TOKENS.filter((t) => t.category === 'stock').map((t) => (
                    <option key={t.symbol} value={t.symbol}>
                      {t.symbol} (Stock)
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Two-Step Allowance & Approval Indicator */}
            <div className="mt-4 p-3.5 bg-[#0F1B38] border border-[#1C3361] rounded-xl text-xs space-y-2">
              <div className="flex justify-between items-center">
                <span className="text-slate-400 flex items-center space-x-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-[#00E5FF]" />
                  <span>ERC-20 Allowance ({tokenIn.symbol}):</span>
                </span>
                <span className={`font-mono font-semibold ${needsApproval ? 'text-amber-400' : 'text-[#00E5FF]'}`}>
                  {allowance > 1e12 ? 'Unlimited' : allowance.toFixed(2)} {tokenIn.symbol} {needsApproval ? '(Insufficient)' : '(Approved)'}
                </span>
              </div>

              {/* Progress Steps */}
              <div className="grid grid-cols-2 gap-2 text-[11px] font-mono pt-1">
                <div className={`p-2 rounded-lg border flex items-center space-x-1.5 ${
                  !needsApproval
                    ? 'bg-[#00E5FF]/10 border-[#00E5FF]/30 text-[#00E5FF]'
                    : 'bg-amber-500/10 border-amber-500/30 text-amber-300'
                }`}>
                  <span className="w-4 h-4 rounded-full bg-slate-900 flex items-center justify-center text-[10px] font-bold">1</span>
                  <span>{needsApproval ? 'Approval Required' : 'Approved ✓'}</span>
                </div>
                <div className={`p-2 rounded-lg border flex items-center space-x-1.5 ${
                  swapExecuted
                    ? 'bg-[#00E5FF]/10 border-[#00E5FF]/30 text-[#00E5FF]'
                    : needsApproval
                    ? 'bg-[#121F3D] border-[#1E335C] text-slate-500'
                    : 'bg-[#00E5FF]/10 border-[#00E5FF]/30 text-[#00E5FF]'
                }`}>
                  <span className="w-4 h-4 rounded-full bg-slate-900 flex items-center justify-center text-[10px] font-bold">2</span>
                  <span>{swapExecuted ? 'Executed ✓' : 'Swap via Tape'}</span>
                </div>
              </div>

              {!needsApproval && !isLiveMode && (
                <button
                  onClick={resetAllowance}
                  className="text-[10px] text-slate-500 hover:text-slate-300 flex items-center space-x-1 pt-0.5"
                >
                  <RefreshCw className="w-2.5 h-2.5" />
                  <span>Reset allowance to test 2-step flow</span>
                </button>
              )}
            </div>

            {/* B2B Partner Integration Drawer */}
            <div className="mt-3 border-t border-[#16274D] pt-3">
              <button
                onClick={() => setShowPartnerConfig(!showPartnerConfig)}
                className="w-full flex items-center justify-between text-xs text-slate-400 hover:text-slate-200 transition-colors py-1"
              >
                <span className="flex items-center space-x-1.5 font-medium">
                  <ShieldCheck className="w-3.5 h-3.5 text-[#00E5FF]" />
                  <span>Partner Treasury & Slippage Config</span>
                </span>
                {showPartnerConfig ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
              </button>

              {showPartnerConfig && (
                <div className="mt-3 p-3.5 bg-[#091124] border border-[#16274D] rounded-xl space-y-3 text-xs">
                  <div>
                    <div className="flex justify-between items-center mb-1">
                      <label className="text-slate-400 font-mono">Partner Treasury Address:</label>
                      <span className={`text-[10px] font-mono px-1.5 py-0.5 rounded border ${
                        !partnerTreasury || partnerTreasury.toLowerCase() === '0x0000000000000000000000000000000000000000'
                          ? 'bg-[#00E5FF]/10 text-[#00E5FF] border-[#00E5FF]/30'
                          : 'bg-amber-500/10 text-amber-300 border-amber-500/30'
                      }`}>
                        {!partnerTreasury || partnerTreasury.toLowerCase() === '0x0000000000000000000000000000000000000000'
                          ? '100% Protocol Treasury'
                          : '50/50 Partner Split'}
                      </span>
                    </div>
                    <input
                      type="text"
                      value={partnerTreasury}
                      onChange={(e) => setPartnerTreasury(e.target.value)}
                      placeholder="0x0000000000000000000000000000000000000000"
                      className="w-full bg-[#0F1B38] border border-[#1E3666] rounded-lg px-2.5 py-1.5 text-slate-200 font-mono text-[11px] outline-none focus:border-[#00E5FF]/50"
                    />
                    <div className="flex items-center space-x-2 mt-2">
                      <button
                        type="button"
                        onClick={() => setPartnerTreasury('0x0000000000000000000000000000000000000000')}
                        className={`px-2 py-1 rounded text-[10px] font-mono border transition-colors ${
                          !partnerTreasury || partnerTreasury.toLowerCase() === '0x0000000000000000000000000000000000000000'
                            ? 'bg-[#00E5FF]/20 text-[#00E5FF] border-[#00E5FF]/40 font-bold'
                            : 'bg-[#121F3D] text-slate-400 border-[#1E335C] hover:text-white'
                        }`}
                      >
                        Default: 100% Protocol (address(0))
                      </button>
                      <button
                        type="button"
                        onClick={() => setPartnerTreasury('0x999999cf1046e68e36E1aA2E0E07105eDDD1f08E')}
                        className={`px-2 py-1 rounded text-[10px] font-mono border transition-colors ${
                          partnerTreasury.toLowerCase() === '0x999999cf1046e68e36e1aa2e0e07105eddd1f08e'
                            ? 'bg-amber-500/20 text-amber-300 border-amber-500/40 font-bold'
                            : 'bg-[#121F3D] text-slate-400 border-[#1E335C] hover:text-white'
                        }`}
                      >
                        Load Test Partner Preset (50/50 Split)
                      </button>
                    </div>
                  </div>
                  <div className="flex justify-between items-center">
                    <span className="text-slate-400">Max Negative Slippage:</span>
                    <div className="flex space-x-2">
                      {[10, 30, 50, 100].map((bps) => (
                        <button
                          key={bps}
                          onClick={() => setSlippageBps(bps)}
                          className={`px-2 py-0.5 rounded text-[11px] font-mono border ${
                            slippageBps === bps
                              ? 'bg-[#00E5FF]/20 text-[#00E5FF] border-[#00E5FF]/40'
                              : 'bg-[#121F3D] text-slate-400 border-[#1E335C]'
                          }`}
                        >
                          {bps / 100}%
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Error Message Alert */}
            {txError && (
              <div className="mt-3 p-3 bg-rose-500/15 border border-rose-500/40 rounded-xl text-xs text-rose-300 flex items-start space-x-2">
                <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                <div className="flex-1 font-mono break-all text-[11px]">{txError}</div>
                <button onClick={() => setTxError('')} className="text-rose-400 hover:text-white text-xs">✕</button>
              </div>
            )}

            {/* Action Buttons: Connect Wallet | Switch Network | Step 1 Approve | Step 2 Swap */}
            {isLiveMode && !walletAddress ? (
              <button
                onClick={connectWallet}
                disabled={isConnecting}
                className="w-full mt-5 py-3.5 px-4 rounded-xl font-extrabold text-sm tracking-wide transition-all flex items-center justify-center space-x-2 bg-gradient-to-r from-[#00F0FF] via-[#00B4D8] to-[#0077B6] hover:brightness-110 text-black shadow-lg shadow-[#00E5FF]/30 active:scale-[0.99]"
              >
                <Wallet className="w-4 h-4 text-black" />
                <span>{isConnecting ? 'Connecting MetaMask...' : 'Connect MetaMask Wallet to Trade'}</span>
              </button>
            ) : isLiveMode && walletAddress && walletChainId !== 4663 ? (
              <button
                onClick={switchChainToRobinhood}
                className="w-full mt-5 py-3.5 px-4 rounded-xl font-extrabold text-sm tracking-wide transition-all flex items-center justify-center space-x-2 bg-amber-500 hover:bg-amber-400 text-black shadow-lg shadow-amber-500/25 active:scale-[0.99]"
              >
                <AlertTriangle className="w-4 h-4 text-black" />
                <span>Switch to Robinhood Chain (Chain ID: 4663)</span>
              </button>
            ) : needsApproval ? (
              <button
                onClick={handleApprove}
                disabled={isApproving || notionalUsd <= 0}
                className={`w-full mt-5 py-3.5 px-4 rounded-xl font-extrabold text-sm tracking-wide transition-all flex items-center justify-center space-x-2 ${
                  isApproving
                    ? 'bg-amber-600/50 text-slate-300 cursor-not-allowed'
                    : 'bg-amber-500 hover:bg-amber-400 text-black shadow-lg shadow-amber-500/25 active:scale-[0.99]'
                }`}
              >
                {isApproving ? (
                  <>
                    <div className="w-4 h-4 border-2 border-black border-t-transparent rounded-full animate-spin"></div>
                    <span>Approving {tokenIn.symbol} on MetaMask...</span>
                  </>
                ) : (
                  <>
                    <Lock className="w-4 h-4 text-black" />
                    <span>Step 1: Approve {tokenIn.symbol} {isLiveMode ? 'on MetaMask' : ''}</span>
                  </>
                )}
              </button>
            ) : (
              <button
                onClick={handleSwap}
                disabled={isSwapping || notionalUsd <= 0 || (Boolean(quote?.isHighPriceImpact) && !allowHighImpact)}
                className={`w-full mt-5 py-3.5 px-4 rounded-xl font-extrabold text-sm tracking-wide transition-all flex items-center justify-center space-x-2 ${
                  isSwapping
                    ? 'bg-[#00B4D8]/50 text-slate-300 cursor-not-allowed'
                    : (Boolean(quote?.isHighPriceImpact) && !allowHighImpact)
                    ? 'bg-rose-950/40 border border-rose-500/40 text-rose-300 cursor-not-allowed'
                    : 'bg-gradient-to-r from-[#00F0FF] via-[#00B4D8] to-[#0077B6] hover:brightness-110 text-black shadow-lg shadow-[#00E5FF]/30 active:scale-[0.99]'
                }`}
              >
                {isSwapping ? (
                  <>
                    <div className="w-4 h-4 border-2 border-black border-t-transparent rounded-full animate-spin"></div>
                    <span>Confirming Swap on MetaMask & {currentChain.name}...</span>
                  </>
                ) : (Boolean(quote?.isHighPriceImpact) && !allowHighImpact) ? (
                  <>
                    <AlertTriangle className="w-4 h-4 text-rose-400" />
                    <span>Price Impact Guard Active (&gt;2.0%)</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="w-4 h-4 text-black" />
                    <span>Step 2: Execute Guaranteed Tape Swap {isLiveMode ? '(Live)' : ''}</span>
                  </>
                )}
              </button>
            )}

            {swapExecuted && (
              <div className="mt-4 p-3.5 bg-[#00E5FF]/10 border border-[#00E5FF]/30 rounded-xl space-y-2 text-xs text-[#00E5FF]">
                <div className="flex items-center justify-between font-semibold">
                  <div className="flex items-center space-x-2">
                    <CheckCircle2 className="w-4 h-4 text-[#00E5FF] shrink-0" />
                    <span>Swap Executed on {currentChain.name}!</span>
                  </div>
                  {txHash && (
                    <a
                      href={`${currentChain.explorerUrl}/tx/${txHash}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center space-x-1 text-[11px] font-mono text-[#00E5FF] bg-[#00E5FF]/20 hover:bg-[#00E5FF]/30 px-2 py-0.5 rounded border border-[#00E5FF]/40 transition-colors"
                    >
                      <span>View on Blockscout</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                </div>
                <div className="text-[#00E5FF]/90 text-[11px] font-mono truncate">
                  Tx: {txHash}
                </div>
                <div className="text-[10px] text-slate-300 font-mono pt-1 border-t border-[#00E5FF]/20 flex justify-between">
                  <span>TapeRouter: {currentChain.routerAddress.slice(0, 8)}...{currentChain.routerAddress.slice(-6)}</span>
                  <span>50/50 Fee Split Enforced</span>
                </div>
              </div>
            )}
          </div>

          {/* Mathematical Invariants Checklist */}
          <div className="bg-[#0B1429] border border-[#172A52] rounded-2xl p-5 text-xs text-slate-400 space-y-2.5">
            <div className="font-semibold text-slate-200 flex items-center space-x-1.5">
              <Lock className="w-3.5 h-3.5 text-[#00E5FF]" />
              <span>Smart Contract Guarantee Checklist (`TapeRouter.sol`)</span>
            </div>
            <div className="grid grid-cols-2 gap-2 text-[11px] font-mono">
              <div className="p-2 bg-[#0F1B38] rounded-lg border border-[#1C325E] flex items-center space-x-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-[#00E5FF]"></span>
                <span>Floor: 8 bps Trigger</span>
              </div>
              <div className="p-2 bg-[#0F1B38] rounded-lg border border-[#1C325E] flex items-center space-x-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-[#00E5FF]"></span>
                <span>Fee: 20% Surplus Share</span>
              </div>
              <div className="p-2 bg-[#0F1B38] rounded-lg border border-[#1C325E] flex items-center space-x-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-[#00E5FF]"></span>
                <span>Cap: 25 bps Notional</span>
              </div>
              <div className="p-2 bg-[#0F1B38] rounded-lg border border-[#1C325E] flex items-center space-x-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-[#00E5FF]"></span>
                <span>Partner: 50/50 Split</span>
              </div>
            </div>
          </div>
        </section>

        {/* Right Column: Side-by-Side Best-Execution Receipt Card (7 cols) */}
        <section className="lg:col-span-7 space-y-5">
          {quote ? (
            <div className="bg-[#0B1429] border border-[#172A52] rounded-2xl p-6 shadow-2xl relative overflow-hidden">
              {/* Receipt Header */}
              <div className="flex items-center justify-between border-b border-[#142347] pb-4 mb-5">
                <div>
                  <div className="text-xs font-mono uppercase text-[#00E5FF] font-semibold tracking-wider flex items-center space-x-1.5">
                    <Award className="w-3.5 h-3.5 text-[#00E5FF]" />
                    <span>Live Execution Receipt ({currentChain.name})</span>
                  </div>
                  <h3 className="text-lg font-bold text-white mt-0.5">
                    Single-Venue Baseline vs. Tape Convex Split
                  </h3>
                </div>
                <div className="text-right">
                  <span className="text-xs text-slate-400">Notional Size</span>
                  <div className="text-sm font-bold text-white font-mono">
                    ${notionalUsd.toLocaleString(undefined, { minimumFractionDigits: 2 })}
                  </div>
                </div>
              </div>

              {/* High Price-Impact Warning Banner & One-Click Auto-Sizing */}
              {quote.isHighPriceImpact && (
                <div className="mb-5 p-4 rounded-xl bg-gradient-to-r from-amber-950/70 via-rose-950/60 to-amber-950/70 border border-amber-500/50 text-amber-200 space-y-3 shadow-lg shadow-amber-900/20">
                  <div className="flex items-start space-x-3">
                    <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5 animate-pulse" />
                    <div className="space-y-1 text-xs">
                      <div className="font-bold text-amber-300 text-sm flex items-center space-x-2">
                        <span>⚠️ Shallow Pool Liquidity Warning</span>
                        <span className="bg-rose-500/20 text-rose-300 border border-rose-500/40 px-2 py-0.5 rounded text-[10px] font-mono">
                          -{quote.priceImpactPct.toFixed(2)}% Impact
                        </span>
                      </div>
                      <p className="text-amber-200/90 leading-relaxed">
                        This order incurs <strong className="text-white">-{quote.priceImpactPct.toFixed(2)}%</strong> price impact vs. Spot Reference. Max recommended clip for <strong className="text-[#00E5FF]">&lt;1.0%</strong> impact is <strong className="text-white">${quote.recommendedMaxClipUsd.toLocaleString()}</strong>.
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-amber-500/20 text-xs">
                    <button
                      onClick={() => setAmountInStr(quote.recommendedMaxClipUsd.toString())}
                      className="px-3 py-1.5 bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold rounded-lg font-mono text-[11px] flex items-center space-x-1.5 shadow-md shadow-amber-400/20 transition-all active:scale-95 cursor-pointer"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>Auto-Size to ${quote.recommendedMaxClipUsd.toLocaleString()} (&lt;1% Impact)</span>
                    </button>

                    <label className="flex items-center space-x-2 cursor-pointer text-amber-300/90 hover:text-amber-200">
                      <input
                        type="checkbox"
                        checked={allowHighImpact}
                        onChange={(e) => setAllowHighImpact(e.target.checked)}
                        className="rounded border-amber-500/60 bg-slate-900 text-amber-500 focus:ring-0 cursor-pointer"
                      />
                      <span className="font-mono text-[11px]">Allow High Price Impact (&gt;2.0%)</span>
                    </label>
                  </div>
                </div>
              )}

              {/* Side-by-side venue breakdown */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                
                {/* 1. Single Venue Baseline (Uniswap v3 only) */}
                <div className="bg-[#0F1B38] border border-[#1C325E] rounded-xl p-4 flex flex-col justify-between">
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">
                        Single-Venue (Baseline)
                      </span>
                      <span className="text-[10px] bg-slate-900 text-slate-300 px-2 py-0.5 rounded font-mono border border-slate-700">
                        Uniswap v3
                      </span>
                    </div>
                    <div className="text-2xl font-mono font-bold text-slate-300">
                      {quote.baselineOutToken.toFixed(4)} <span className="text-xs text-slate-500">{tokenOut.symbol}</span>
                    </div>
                    <div className="text-xs text-slate-500 font-mono mt-0.5">
                      ${quote.baselineOutUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </div>
                  </div>

                  <div className="mt-4 pt-3 border-t border-[#172A52] text-[11px] space-y-1.5 text-slate-400">
                    <div className="flex justify-between">
                      <span>Execution Route:</span>
                      <span className="text-slate-300 font-mono">100% Unsplit Pool</span>
                    </div>
                    <div className="flex justify-between">
                      <span>Live Pool Source:</span>
                      <span className="text-slate-300 font-mono">Uniswap v3 (QuoterV2)</span>
                    </div>
                    <div className="flex justify-between">
                      <span>User Surplus:</span>
                      <span className="text-slate-500 font-mono">$0.00 (0 bps)</span>
                    </div>
                  </div>
                </div>

                {/* 2. Tape Split-Route Engine */}
                <div className="bg-gradient-to-br from-[#0C2240] to-[#0A162B] border border-[#00E5FF]/50 rounded-xl p-4 flex flex-col justify-between relative shadow-lg shadow-[#00E5FF]/10">
                  <div className="absolute top-3 right-3">
                    <span className="px-2 py-0.5 text-[10px] font-bold bg-[#00E5FF] text-black rounded-full font-mono shadow-[0_0_10px_rgba(0,229,255,0.4)]">
                      +{quote.netSavingsBps.toFixed(1)} bps NET
                    </span>
                  </div>

                  <div>
                    <div className="flex items-center space-x-1.5 mb-2">
                      <span className="text-xs font-semibold text-[#00E5FF] uppercase tracking-wider">
                        Tape Split-Route
                      </span>
                    </div>
                    <div className="text-2xl font-mono font-bold text-white">
                      {quote.netUserOutToken.toFixed(4)} <span className="text-xs text-[#00E5FF]">{tokenOut.symbol}</span>
                    </div>
                    <div className="text-xs text-[#00E5FF]/90 font-mono mt-0.5">
                      ${quote.netUserOutUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </div>
                  </div>

                  <div className="mt-4 pt-3 border-t border-[#00E5FF]/20 text-[11px] space-y-2 text-slate-300">
                    {/* Expanded Convex Pool Allocation Box */}
                    <div className="p-3 bg-[#09152C] border border-[#00E5FF]/40 rounded-xl space-y-2.5 shadow-inner">
                      <div className="flex items-center justify-between">
                        <span className="text-[#00E5FF] font-bold flex items-center space-x-1.5 text-xs">
                          <Layers className="w-3.5 h-3.5 text-[#00E5FF]" />
                          <span>Convex Allocation ({quote.legs?.length || 1} Pools Hit):</span>
                        </span>
                        <span className="text-[10px] font-mono text-[#38BDF8] bg-[#00E5FF]/10 px-2 py-0.5 rounded border border-[#00E5FF]/20">
                          {quote.legs?.length && quote.legs.length > 1 ? 'Optimal Multi-Venue Split' : 'Deepest Pool Baseline'}
                        </span>
                      </div>

                      {/* Stacked visual distribution bar */}
                      <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden flex shadow-inner">
                        {quote.legs?.map((leg, idx) => (
                          <div
                            key={idx}
                            style={{ width: `${leg.percentage}%` }}
                            className={`${
                              idx === 0
                                ? 'bg-[#00E5FF] shadow-[0_0_8px_rgba(0,229,255,0.5)]'
                                : idx === 1
                                ? 'bg-indigo-400 shadow-[0_0_8px_rgba(129,140,248,0.5)]'
                                : 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.5)]'
                            } transition-all duration-300`}
                            title={`${leg.venue}: ${leg.percentage}%`}
                          />
                        ))}
                      </div>

                      {/* Pool-by-Pool Details Cards */}
                      <div className="space-y-1.5">
                        {quote.legs?.map((leg, idx) => (
                          <div
                            key={idx}
                            className="p-2.5 bg-[#0C1A38]/90 border border-[#172E5E] rounded-lg text-xs font-mono flex items-center justify-between hover:border-[#00E5FF]/30 transition-colors"
                          >
                            <div className="space-y-0.5 pr-2">
                              <div className="flex items-center space-x-1.5">
                                <span className={`w-2 h-2 rounded-full ${idx === 0 ? 'bg-[#00E5FF]' : idx === 1 ? 'bg-indigo-400' : 'bg-emerald-400'} animate-pulse`}></span>
                                <span className="text-white font-bold text-[11px]">{leg.venue}</span>
                                <span className="bg-[#00E5FF]/15 text-[#00E5FF] px-1.5 py-0.5 rounded text-[9px] font-semibold border border-[#00E5FF]/20">
                                  {leg.feeTier}
                                </span>
                              </div>
                              <div className="text-slate-400 text-[10px] flex items-center space-x-1.5 pl-3.5">
                                <span>{leg.poolType}</span>
                                {leg.targetAddress && (
                                  <span className="text-slate-500 font-mono">
                                    • {leg.targetAddress.slice(0, 6)}...{leg.targetAddress.slice(-4)}
                                  </span>
                                )}
                              </div>
                            </div>

                            <div className="text-right shrink-0">
                              <div className="text-[#00E5FF] font-bold text-xs">
                                {leg.percentage}% Split
                              </div>
                              <div className="text-slate-300 text-[10px]">
                                ${leg.amountInUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">Price Impact vs Spot:</span>
                      <span className={`font-mono font-semibold ${quote.isHighPriceImpact ? 'text-amber-400' : 'text-slate-300'}`}>
                        -{quote.priceImpactPct.toFixed(2)}%
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">Gross Price Improvement:</span>
                      <span className="text-[#00E5FF] font-mono font-bold">
                        +{quote.grossSurplusBps.toFixed(1)} bps (+${quote.grossSurplusUsd.toFixed(2)})
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">Net Extra to User:</span>
                      <span className="text-[#38BDF8] font-mono font-bold">
                        +{quote.netSavingsBps.toFixed(1)} bps (+${quote.netSurplusUsd.toFixed(2)})
                      </span>
                    </div>
                  </div>
                </div>

              </div>

              {/* Performance Fee & Partner Treasury Monetization Banner */}
              <div className="mt-5 p-4 bg-[#0F1B38] border border-[#1E3666] rounded-xl space-y-3">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-slate-300 font-semibold flex items-center space-x-1.5">
                    <DollarSign className="w-3.5 h-3.5 text-amber-400" />
                    <span>Performance Monetization Breakdown</span>
                  </span>
                  {quote.hasFee ? (
                    <span className="text-[#00E5FF] font-mono text-[11px] bg-[#00E5FF]/10 px-2 py-0.5 rounded border border-[#00E5FF]/30 font-bold">
                      {!partnerTreasury || partnerTreasury.toLowerCase() === '0x0000000000000000000000000000000000000000'
                        ? 'Surplus ≥ 8 bps Trigger Reached (100% Unsplit Protocol Retention)'
                        : 'Surplus ≥ 8 bps Trigger Reached (Fee Shared 50/50)'}
                    </span>
                  ) : (
                    <span className="text-[#38BDF8] font-mono text-[11px] bg-[#38BDF8]/10 px-2 py-0.5 rounded border border-[#38BDF8]/30 font-bold">
                      $0 Protocol Fee Guaranteed (Savings &lt; 8 bps)
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-[#172A52] text-xs">
                  {/* Total Performance Fee */}
                  <div className="bg-[#091124] p-2.5 rounded-lg border border-[#16274D]">
                    <div className="text-slate-400 text-[11px]">Total Fee Captured:</div>
                    <div className="text-sm font-mono font-bold text-white mt-0.5">
                      ${quote.totalFeeUsd.toFixed(2)}
                    </div>
                    <div className="text-[10px] text-slate-500">20% surplus share (80% kept by user)</div>
                  </div>

                  {/* Partner Kickback */}
                  <div className={`bg-[#091124] p-2.5 rounded-lg border ${
                    !partnerTreasury || partnerTreasury.toLowerCase() === '0x0000000000000000000000000000000000000000'
                      ? 'border-[#16274D]'
                      : 'border-amber-500/30'
                  }`}>
                    <div className={`${
                      !partnerTreasury || partnerTreasury.toLowerCase() === '0x0000000000000000000000000000000000000000'
                        ? 'text-slate-400'
                        : 'text-amber-400 font-semibold'
                    } text-[11px]`}>
                      Partner Kickback:
                    </div>
                    <div className={`text-sm font-mono font-bold mt-0.5 ${
                      !partnerTreasury || partnerTreasury.toLowerCase() === '0x0000000000000000000000000000000000000000'
                        ? 'text-slate-500'
                        : 'text-amber-300'
                    }`}>
                      +${quote.partnerFeeUsd.toFixed(2)}
                    </div>
                    <div className="text-[10px] text-slate-500">
                      {!partnerTreasury || partnerTreasury.toLowerCase() === '0x0000000000000000000000000000000000000000'
                        ? 'Unsplit Direct Swap Mode (0%)'
                        : 'Instant revenue share (50%)'}
                    </div>
                  </div>

                  {/* Tape Protocol Treasury */}
                  <div className="bg-[#091124] p-2.5 rounded-lg border border-[#16274D]">
                    <div className="text-slate-400 text-[11px]">Tape Protocol Treasury:</div>
                    <div className="text-sm font-mono font-bold text-[#00E5FF] mt-0.5">
                      +${quote.tapeFeeUsd.toFixed(2)}
                    </div>
                    <div className="text-[10px] text-slate-500">
                      {!partnerTreasury || partnerTreasury.toLowerCase() === '0x0000000000000000000000000000000000000000'
                        ? '100% protocol retained'
                        : 'Protocol surplus share (50%)'}
                    </div>
                  </div>
                </div>
              </div>

              {/* Ready-to-Sign Calldata Preview */}
              <div className="mt-4 p-3 bg-[#080E1C] rounded-xl border border-[#16274D] text-[11px]">
                <div className="flex justify-between items-center text-slate-400 mb-1">
                  <span className="font-mono">Ready-to-Sign Calldata (`TapeRouter.sol`):</span>
                  <a
                    href={`${currentChain.explorerUrl}/address/${currentChain.routerAddress}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-[10px] bg-[#121F3D] text-[#00E5FF] hover:text-[#00F0FF] px-2 py-0.5 rounded font-mono border border-[#1E3666]"
                  >
                    Router: {currentChain.routerAddress.slice(0, 6)}...{currentChain.routerAddress.slice(-4)} ↗
                  </a>
                </div>
                <div className="font-mono text-slate-400 truncate bg-[#050912] p-2 rounded border border-[#101A30]">
                  {quote.calldata}
                </div>
              </div>

            </div>
          ) : (
            <div className="bg-[#0B1429] border border-[#172A52] rounded-2xl p-12 text-center text-slate-500 flex flex-col items-center justify-center space-y-2">
              <div className="w-6 h-6 border-2 border-[#00E5FF] border-t-transparent rounded-full animate-spin"></div>
              <span>Querying Live On-Chain Uniswap Rails via Multicall3...</span>
            </div>
          )}
        </section>
      </>
    )}

      </main>

      {/* Footer */}
      <footer className="border-t border-[#142347] py-4 px-6 text-xs text-slate-500 flex flex-col sm:flex-row justify-between items-center max-w-7xl mx-auto w-full">
        <div className="flex items-center space-x-2">
          <span>Tape Finance v2 &copy; 2026 | Verified Robinhood Chain Infrastructure</span>
        </div>
        <div className="flex space-x-4 mt-2 sm:mt-0 font-mono text-[11px]">
          <span>Chain ID: {currentChain.id}</span>
          <span>Multicall3: 0xcA11...CA11</span>
          <span>QuoterV2: 0x33e8...A9E7</span>
        </div>
      </footer>
    </div>
  );
}

export default App;
