import React, { useState, useEffect } from 'react';
import {
  Layers,
  Sparkles,
  Zap,
  TrendingUp,
  ShieldCheck,
  AlertTriangle,
  CheckCircle2,
  Lock,
  RefreshCw,
  Sliders,
  Plus,
  Trash2,
  ExternalLink,
  DollarSign,
  ChevronRight,
  PieChart,
} from 'lucide-react';
import {
  createWalletClient,
  custom,
  formatUnits,
  parseUnits,
  maxUint256,
  type Address,
  type Hex,
} from 'viem';
import { TOKENS, BASKET_PRESETS, type Token, type BasketPreset } from '../tokens';
import {
  getLiveBasketQuote,
  type LiveBasketQuoteResult,
  publicClient,
  ERC20_ABI,
  DEFAULT_ROUTER_ADDRESS,
  ROBINHOOD_CHAIN_PARAMS,
} from '../liveQuoter';
import { computeLiveMarketSession } from './MarketRegimeBadge';

export interface BasketSwapProps {
  walletAddress: string | null;
  walletChainId: number | null;
  isLiveMode: boolean;
  switchChainToRobinhood: () => Promise<void>;
  connectWallet: () => Promise<void>;
  isConnecting: boolean;
  partnerTreasury: string;
}

interface SelectedLeg {
  token: Token;
  weightBps: number; // e.g. 2500 = 25%
}

export function BasketSwap({
  walletAddress,
  walletChainId,
  isLiveMode,
  switchChainToRobinhood,
  connectWallet,
  isConnecting,
  partnerTreasury,
}: BasketSwapProps) {
  // Quote asset (fromToken)
  const quoteTokens = TOKENS.filter((t) => t.category === 'quote');
  const allStockTokens = TOKENS.filter((t) => t.category === 'stock');

  const [fromToken, setFromToken] = useState<Token>(quoteTokens[0]); // USDG
  const [amountInStr, setAmountInStr] = useState<string>('100');
  const [activePresetId, setActivePresetId] = useState<string>('mag7');

  // Initialize with Magnificent 7 preset
  const [legs, setLegs] = useState<SelectedLeg[]>(() => {
    const mag7 = BASKET_PRESETS[0];
    return mag7.allocations.map((a) => ({
      token: allStockTokens.find((t) => t.symbol === a.symbol) || allStockTokens[0],
      weightBps: a.weightBps,
    }));
  });

  const [customTokenInput, setCustomTokenInput] = useState<string>('');
  const [quote, setQuote] = useState<LiveBasketQuoteResult | null>(null);
  const [isLoadingQuote, setIsLoadingQuote] = useState<boolean>(false);
  const [slippageBps, setSlippageBps] = useState<number>(50);

  // Allowance & execution states
  const [realAllowance, setRealAllowance] = useState<number>(0);
  const [simulatedAllowance, setSimulatedAllowance] = useState<number>(0);
  const [userBalance, setUserBalance] = useState<number>(0);
  const [isApproving, setIsApproving] = useState<boolean>(false);
  const [isSwapping, setIsSwapping] = useState<boolean>(false);
  const [swapExecuted, setSwapExecuted] = useState<boolean>(false);
  const [txHash, setTxHash] = useState<string>('');
  const [txError, setTxError] = useState<string>('');

  const amountIn = parseFloat(amountInStr) || 0;
  const totalWeightBps = legs.reduce((s, l) => s + l.weightBps, 0);
  const isWeightValid = totalWeightBps === 10000;
  const effectiveAllowance = isLiveMode && walletAddress ? realAllowance : simulatedAllowance;

  // Refresh wallet balance and allowance
  const refreshWalletState = async () => {
    if (!walletAddress || !isLiveMode) return;
    try {
      const [bal, allow] = await Promise.all([
        publicClient.readContract({
          address: fromToken.address as Address,
          abi: ERC20_ABI,
          functionName: 'balanceOf',
          args: [walletAddress as Address],
        }),
        publicClient.readContract({
          address: fromToken.address as Address,
          abi: ERC20_ABI,
          functionName: 'allowance',
          args: [walletAddress as Address, DEFAULT_ROUTER_ADDRESS as Address],
        }),
      ]);
      setUserBalance(Number(formatUnits(bal, fromToken.decimals)));
      setRealAllowance(Number(formatUnits(allow, fromToken.decimals)));
    } catch (err) {
      console.warn('Error reading on-chain balance/allowance:', err);
    }
  };

  useEffect(() => {
    refreshWalletState();
    const interval = setInterval(refreshWalletState, 5000);
    return () => clearInterval(interval);
  }, [walletAddress, isLiveMode, fromToken]);

  // Load Preset
  const handleSelectPreset = (preset: BasketPreset) => {
    setActivePresetId(preset.id);
    const newLegs: SelectedLeg[] = [];
    for (const alloc of preset.allocations) {
      const found = allStockTokens.find((t) => t.symbol === alloc.symbol);
      if (found) {
        newLegs.push({ token: found, weightBps: alloc.weightBps });
      }
    }
    setLegs(newLegs);
    setSwapExecuted(false);
  };

  // Equalize weights evenly
  const handleEqualizeWeights = () => {
    if (legs.length === 0) return;
    const baseWeight = Math.floor(10000 / legs.length);
    const remainder = 10000 - baseWeight * legs.length;
    const updated = legs.map((leg, idx) => ({
      ...leg,
      weightBps: idx === 0 ? baseWeight + remainder : baseWeight,
    }));
    setLegs(updated);
    setActivePresetId('custom');
    setSwapExecuted(false);
  };

  // Adjust leg weight
  const handleUpdateWeight = (index: number, newPct: number) => {
    const updated = [...legs];
    updated[index].weightBps = Math.max(0, Math.round(newPct * 100));
    setLegs(updated);
    setActivePresetId('custom');
    setSwapExecuted(false);
  };

  // Remove leg
  const handleRemoveLeg = (index: number) => {
    if (legs.length <= 2) {
      alert('Portfolio basket must have at least 2 stock legs.');
      return;
    }
    const updated = legs.filter((_, i) => i !== index);
    setLegs(updated);
    setActivePresetId('custom');
    setSwapExecuted(false);
  };

  // Add stock to basket
  const handleAddStock = (token: Token) => {
    if (legs.length >= 8) {
      alert('Maximum 8 stock legs supported in a single atomic basket swap.');
      return;
    }
    if (legs.some((l) => l.token.address.toLowerCase() === token.address.toLowerCase())) {
      alert(`${token.symbol} is already in the basket.`);
      return;
    }
    const updated = [...legs, { token, weightBps: 1000 }];
    setLegs(updated);
    setActivePresetId('custom');
    setSwapExecuted(false);
  };

  // Fetch Live Basket Quote
  useEffect(() => {
    let active = true;
    if (amountIn <= 0 || !isWeightValid || legs.length < 2) {
      setQuote(null);
      return;
    }

    const fetchQuote = async () => {
      setIsLoadingQuote(true);
      try {
        const result = await getLiveBasketQuote({
          fromTokenAddress: fromToken.address,
          fromTokenSymbol: fromToken.symbol,
          fromTokenDecimals: fromToken.decimals,
          amountInTokens: amountIn,
          allocations: legs.map((l) => ({
            toToken: l.token.address,
            symbol: l.token.symbol,
            weightBps: l.weightBps,
          })),
          userAddress: walletAddress || '0x0000000000000000000000000000000000000001',
          partnerTreasury,
          slippageBps,
        });
        if (active) {
          setQuote(result);
        }
      } catch (err) {
        console.warn('Basket quote fetch failed:', err);
      } finally {
        if (active) {
          setIsLoadingQuote(false);
        }
      }
    };

    const timer = setTimeout(fetchQuote, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [fromToken, amountIn, legs, isWeightValid, slippageBps, partnerTreasury, walletAddress]);

  // Step 1: Approve USDG/Quote token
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

        const approveHash = await walletClient.writeContract({
          address: fromToken.address as Address,
          abi: ERC20_ABI,
          functionName: 'approve',
          args: [DEFAULT_ROUTER_ADDRESS as Address, maxUint256],
        });

        await publicClient.waitForTransactionReceipt({ hash: approveHash });
        await refreshWalletState();
      } catch (err: any) {
        console.error('Approval failed:', err);
        setTxError(err.shortMessage || err.message || 'Approval rejected');
      } finally {
        setIsApproving(false);
      }
    } else {
      setTimeout(() => {
        setSimulatedAllowance(amountIn * 10);
        setIsApproving(false);
      }, 500);
    }
  };

  // Step 2: Execute 1-Click Multi-Stock Basket Swap (Single Tx)
  const handleExecuteBasketSwap = async () => {
    setTxError('');
    setIsSwapping(true);
    setSwapExecuted(false);

    if (isLiveMode && walletAddress && window.ethereum && quote && quote.calldata && quote.calldata !== '0x') {
      try {
        if (walletChainId !== 4663) {
          await switchChainToRobinhood();
        }
        const walletClient = createWalletClient({
          account: walletAddress as Address,
          transport: custom(window.ethereum),
        });

        const hash = await walletClient.sendTransaction({
          to: DEFAULT_ROUTER_ADDRESS as Address,
          data: quote.calldata,
          value: 0n,
        });

        setTxHash(hash);
        await publicClient.waitForTransactionReceipt({ hash });
        setSwapExecuted(true);
        await refreshWalletState();
      } catch (err: any) {
        console.error('Basket swap execution failed:', err);
        setTxError(err.shortMessage || err.message || 'Transaction rejected or reverted');
      } finally {
        setIsSwapping(false);
      }
    } else {
      // Simulation mode
      setTimeout(() => {
        const mockHash = `0x${Array.from({ length: 64 }, () => Math.floor(Math.random() * 16).toString(16)).join('')}`;
        setTxHash(mockHash);
        setSwapExecuted(true);
        setIsSwapping(false);
      }, 700);
    }
  };

  const marketSession = computeLiveMarketSession();

  return (
    <div className="lg:col-span-12 grid grid-cols-1 lg:grid-cols-12 gap-8">
      {/* Left Column: Basket Creator & Allocations (6 cols) */}
      <section className="lg:col-span-6 space-y-5">
        <div className="bg-[#0B1429] border border-[#172A52] rounded-2xl p-6 shadow-2xl relative">
          {/* Header */}
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center space-x-2.5">
              <div className="p-2 rounded-xl bg-[#00E5FF]/10 text-[#00E5FF] border border-[#00E5FF]/20">
                <PieChart className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-base font-bold text-white flex items-center space-x-2">
                  <span>1-Click Stock Basket</span>
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                    Atomic v2.2
                  </span>
                </h2>
                <p className="text-xs text-slate-400">
                  Swap {fromToken.symbol} into a diversified portfolio in 1 single signature
                </p>
              </div>
            </div>

            {/* Total Weight Meter */}
            <div
              className={`px-3 py-1 rounded-xl text-xs font-mono font-bold border transition-all ${
                isWeightValid
                  ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                  : 'bg-rose-500/10 border-rose-500/30 text-rose-300 animate-pulse'
              }`}
            >
              Weight: {(totalWeightBps / 100).toFixed(0)}% / 100%
            </div>
          </div>

          {/* Quick-Fill Presets */}
          <div className="mb-4">
            <div className="text-xs text-slate-400 mb-2 flex items-center justify-between">
              <span>Quick-Fill Basket Presets:</span>
              <button
                type="button"
                onClick={handleEqualizeWeights}
                className="text-[11px] text-[#00E5FF] hover:underline flex items-center space-x-1"
              >
                <Sliders className="w-3 h-3" />
                <span>Equalize Weights</span>
              </button>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {BASKET_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  onClick={() => handleSelectPreset(preset)}
                  className={`p-2.5 rounded-xl border text-left transition-all ${
                    activePresetId === preset.id
                      ? 'bg-[#10244C] border-[#00E5FF] shadow-[0_0_15px_rgba(0,229,255,0.2)] text-white'
                      : 'bg-[#0E1A38] border-[#1A315E] text-slate-300 hover:border-[#00E5FF]/40'
                  }`}
                >
                  <div className="text-base mb-1">{preset.icon}</div>
                  <div className="text-xs font-bold truncate">{preset.name}</div>
                  <div className="text-[10px] text-slate-400 mt-0.5 truncate">{preset.allocations.length} stocks</div>
                </button>
              ))}
            </div>
          </div>

          {/* Basket Input Amount */}
          <div className="bg-[#0F1B38] border border-[#1E3666] rounded-xl p-4 mb-4">
            <div className="flex justify-between items-center text-xs text-slate-400 mb-2">
              <div className="flex items-center space-x-2">
                <span>Total Investment Amount</span>
                {walletAddress && isLiveMode && (
                  <span className="text-[11px] font-mono text-slate-400">
                    (Bal: {userBalance.toFixed(2)} {fromToken.symbol})
                  </span>
                )}
              </div>
              <div className="flex space-x-1">
                {[50, 100, 500, 1000, 5000].map((val) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => {
                      setAmountInStr(val.toString());
                      setSwapExecuted(false);
                    }}
                    className={`px-1.5 py-0.5 text-[11px] font-mono rounded border ${
                      amountIn === val
                        ? 'bg-[#00E5FF] text-black font-bold border-[#00F0FF]'
                        : 'bg-[#142347] text-slate-300 border-[#1E3666]'
                    }`}
                  >
                    ${val >= 1000 ? `${val / 1000}k` : val}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center justify-between">
              <input
                type="number"
                value={amountInStr}
                onChange={(e) => {
                  setAmountInStr(e.target.value);
                  setSwapExecuted(false);
                }}
                placeholder="100.00"
                className="bg-transparent text-2xl font-mono font-bold text-white outline-none w-2/3"
              />
              <select
                value={fromToken.symbol}
                onChange={(e) => {
                  const t = quoteTokens.find((tok) => tok.symbol === e.target.value);
                  if (t) setFromToken(t);
                }}
                className="bg-[#142347] border border-[#1E3666] text-white font-mono text-sm px-3 py-1.5 rounded-lg font-bold outline-none cursor-pointer"
              >
                {quoteTokens.map((t) => (
                  <option key={t.symbol} value={t.symbol}>
                    {t.symbol}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Allocation Legs Builder */}
          <div className="space-y-2.5 mb-4">
            <div className="flex justify-between items-center text-xs text-slate-400">
              <span>Portfolio Allocation ({legs.length}/8 stocks)</span>
              <span>Min 2, Max 8 legs</span>
            </div>

            <div className="space-y-2 max-h-[360px] overflow-y-auto pr-1">
              {legs.map((leg, index) => {
                const legAmountUsd = (amountIn * leg.weightBps) / 10000;
                return (
                  <div
                    key={`${leg.token.symbol}-${index}`}
                    className="p-3 bg-[#0E1A38] border border-[#1A315E] rounded-xl flex items-center justify-between space-x-3 hover:border-[#00E5FF]/30 transition-all"
                  >
                    {/* Stock Symbol & Price */}
                    <div className="flex items-center space-x-2.5 w-1/3">
                      <div className={`w-8 h-8 rounded-lg bg-gradient-to-br ${leg.token.logoColor} flex items-center justify-center text-white font-bold text-xs shadow-sm`}>
                        {leg.token.symbol.slice(0, 3)}
                      </div>
                      <div>
                        <div className="font-bold text-white text-xs leading-none">{leg.token.symbol}</div>
                        <div className="text-[10px] text-slate-400 mt-1">${leg.token.priceUsd.toFixed(2)}</div>
                      </div>
                    </div>

                    {/* Weight Slider & Percentage Input */}
                    <div className="flex items-center space-x-2 flex-1">
                      <input
                        type="range"
                        min="0"
                        max="100"
                        step="1"
                        value={Math.round(leg.weightBps / 100)}
                        onChange={(e) => handleUpdateWeight(index, parseFloat(e.target.value) || 0)}
                        className="w-full accent-[#00E5FF] h-1.5 bg-[#172A52] rounded-lg cursor-pointer"
                      />
                      <div className="flex items-center space-x-1 w-16">
                        <input
                          type="number"
                          min="0"
                          max="100"
                          value={Math.round(leg.weightBps / 100)}
                          onChange={(e) => handleUpdateWeight(index, parseFloat(e.target.value) || 0)}
                          className="w-10 bg-[#142347] border border-[#1E3666] text-white text-right text-xs font-mono font-bold rounded px-1 py-0.5 outline-none"
                        />
                        <span className="text-slate-400 text-xs font-mono">%</span>
                      </div>
                    </div>

                    {/* Dollar Allocation & Remove */}
                    <div className="flex items-center space-x-2">
                      <span className="text-xs font-mono text-emerald-400 font-bold whitespace-nowrap">
                        ${legAmountUsd.toFixed(2)}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleRemoveLeg(index)}
                        title="Remove Stock"
                        className="p-1 rounded text-slate-500 hover:text-rose-400 hover:bg-rose-500/10 transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Add Stock Dropdown (All 17 registered Robinhood stocks) */}
            {legs.length < 8 && (
              <div className="pt-2">
                <select
                  value=""
                  onChange={(e) => {
                    const found = allStockTokens.find((t) => t.symbol === e.target.value);
                    if (found) handleAddStock(found);
                  }}
                  className="w-full bg-[#101E3D] hover:bg-[#14254D] border border-dashed border-[#1E3666] hover:border-[#00E5FF]/50 text-slate-300 text-xs font-medium py-2 px-3 rounded-xl outline-none cursor-pointer text-center"
                >
                  <option value="" disabled>
                    + Add Tokenized Stock to Basket (All Robinhood Chain Equities)...
                  </option>
                  {allStockTokens
                    .filter((t) => !legs.some((l) => l.token.address.toLowerCase() === t.address.toLowerCase()))
                    .map((t) => (
                      <option key={t.symbol} value={t.symbol}>
                        {t.symbol} — {t.name} (${t.priceUsd.toFixed(2)})
                      </option>
                    ))}
                </select>
              </div>
            )}
          </div>

          {/* Validation Notice */}
          {!isWeightValid && (
            <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center justify-between mb-4">
              <div className="flex items-center space-x-2">
                <AlertTriangle className="w-4 h-4 text-rose-400" />
                <span>
                  Total weights must equal 100% (currently {(totalWeightBps / 100).toFixed(0)}%).
                </span>
              </div>
              <button
                type="button"
                onClick={handleEqualizeWeights}
                className="px-2 py-1 bg-rose-500/20 text-rose-200 rounded font-semibold text-[11px] hover:bg-rose-500/30"
              >
                Auto-Fix to 100%
              </button>
            </div>
          )}

          {/* Approval & Execution Buttons */}
          <div className="space-y-3">
            {effectiveAllowance < amountIn ? (
              <button
                onClick={handleApprove}
                disabled={isApproving || amountIn <= 0}
                className="w-full py-3.5 rounded-xl font-bold text-sm bg-gradient-to-r from-amber-400 via-amber-300 to-amber-400 text-black shadow-lg shadow-amber-500/20 active:scale-98 transition-all flex items-center justify-center space-x-2 disabled:opacity-50 cursor-pointer"
              >
                <Lock className="w-4 h-4 text-black" />
                <span>
                  {isApproving
                    ? `Approving ${fromToken.symbol}...`
                    : `Step 1: Approve ${fromToken.symbol} for TapeRouter`}
                </span>
              </button>
            ) : (
              <button
                onClick={handleExecuteBasketSwap}
                disabled={isSwapping || !isWeightValid || amountIn <= 0 || !quote}
                className="w-full py-4 rounded-xl font-bold text-sm bg-gradient-to-r from-[#00E5FF] via-[#00B4D8] to-[#0077B6] hover:from-[#00F0FF] hover:to-[#0096C7] text-black shadow-xl shadow-[#00E5FF]/25 active:scale-98 transition-all flex items-center justify-center space-x-2 disabled:opacity-40 cursor-pointer"
              >
                <Zap className="w-4 h-4 text-black" />
                <span>
                  {isSwapping
                    ? 'Executing 1-Click Atomic Basket Swap...'
                    : `Execute 1-Click Basket Swap (${legs.length} Equities)`}
                </span>
              </button>
            )}

            {/* Error Display */}
            {txError && (
              <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs font-mono">
                {txError}
              </div>
            )}

            {/* Success Display */}
            {swapExecuted && (
              <div className="p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs space-y-2">
                <div className="flex items-center space-x-2 font-bold">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                  <span>Basket Swap Successfully Executed in 1 Atomic Tx!</span>
                </div>
                <div className="font-mono text-[11px] text-slate-300">
                  Transaction Hash:{' '}
                  <a
                    href={`https://robinhoodchain.blockscout.com/tx/${txHash}`}
                    target="_blank"
                    rel="noreferrer"
                    className="underline text-[#00E5FF] hover:text-white inline-flex items-center space-x-1"
                  >
                    <span>{txHash.slice(0, 10)}...{txHash.slice(-8)}</span>
                    <ExternalLink className="w-3 h-3 inline" />
                  </a>
                </div>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Right Column: Execution Route & Analytics (6 cols) */}
      <section className="lg:col-span-6 space-y-5">
        <div className="bg-[#0B1429] border border-[#172A52] rounded-2xl p-6 shadow-2xl space-y-5">
          {/* Header */}
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold text-white flex items-center space-x-2">
              <Layers className="w-4 h-4 text-[#00E5FF]" />
              <span>Basket Execution Breakdown</span>
            </h3>
            {quote && (
              <div className="text-xs font-mono text-slate-400 flex items-center space-x-2">
                <span className="text-emerald-400 font-semibold">{quote.roundTripMs}ms</span>
                <span>• {quote.isFallback ? 'Simulated' : 'Solver Live'}</span>
              </div>
            )}
          </div>

          {/* Market Volatility Regime Status */}
          <div className={`p-3.5 rounded-xl border flex items-center justify-between text-xs font-mono ${
            marketSession.regime === 'REGULAR_HOURS'
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
              : marketSession.regime === 'OPEN_CLOSE_VOLATILITY'
              ? 'bg-amber-500/10 border-amber-500/30 text-amber-300'
              : 'bg-indigo-500/10 border-indigo-500/30 text-indigo-300'
          }`}>
            <div className="flex items-center space-x-2">
              <span className={`w-2.5 h-2.5 rounded-full ${marketSession.dotColor}`}></span>
              <div>
                <span className="font-bold">{marketSession.name}</span>
                <span className="text-[11px] opacity-75 ml-1.5">[{marketSession.timeStr}]</span>
              </div>
            </div>
            <div className="text-right">
              <span className="font-bold">{quote?.tickDriftBufferBps || marketSession.bufferBps} bps</span>
              <span className="text-[10px] opacity-75 ml-1">Drift Protection</span>
            </div>
          </div>

          {/* Legs Preview Table */}
          {quote ? (
            <div className="space-y-3">
              <div className="text-xs text-slate-400 font-medium">Output Allocations (Atomic Batch)</div>
              <div className="space-y-2">
                {quote.legs.map((legQuote, idx) => (
                  <div
                    key={`${legQuote.symbol}-${idx}`}
                    className="p-3 bg-[#0F1B38] border border-[#1E3666] rounded-xl flex items-center justify-between text-xs"
                  >
                    <div className="flex items-center space-x-2.5">
                      <div className="w-7 h-7 rounded-lg bg-[#142347] border border-[#1E3666] flex items-center justify-center font-bold text-white text-[11px]">
                        {legQuote.symbol.slice(0, 3)}
                      </div>
                      <div>
                        <div className="font-bold text-white flex items-center space-x-1.5">
                          <span>{legQuote.symbol}</span>
                          <span className="text-[10px] font-mono text-[#00E5FF]">({(legQuote.weightBps / 100).toFixed(0)}%)</span>
                        </div>
                        <div className="text-[10px] text-slate-400">
                          {legQuote.routeSplit}
                        </div>
                      </div>
                    </div>

                    <div className="text-right font-mono">
                      <div className="text-white font-bold">
                        {legQuote.expectedOutTokens > 0
                          ? legQuote.expectedOutTokens.toFixed(4)
                          : ((legQuote.amountInTokens * 0.999) / (TOKENS.find(t => t.symbol === legQuote.symbol)?.priceUsd || 100)).toFixed(4)}{' '}
                        {legQuote.symbol}
                      </div>
                      <div className="text-[10px] text-emerald-400">
                        ${legQuote.amountInUsd.toFixed(2)} USD
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {/* Atomic Safety Guarantee */}
              <div className="p-3.5 bg-[#080E1C] rounded-xl border border-[#16274D] space-y-2 text-xs">
                <div className="flex justify-between items-center text-slate-400">
                  <span className="flex items-center space-x-1.5">
                    <ShieldCheck className="w-4 h-4 text-emerald-400" />
                    <span className="font-medium text-slate-200">TapeRouter Atomic Guarantee</span>
                  </span>
                  <span className="font-mono text-emerald-400 font-bold">All-or-Nothing</span>
                </div>
                <p className="text-[11px] text-slate-400">
                  All {legs.length} equity purchases execute in a single EVM transaction against{' '}
                  <code className="text-[#00E5FF] font-mono">
                    {DEFAULT_ROUTER_ADDRESS.slice(0, 6)}...{DEFAULT_ROUTER_ADDRESS.slice(-4)}
                  </code>
                  . If any venue ticks drift past {quote.tickDriftBufferBps} bps, the entire swap reverts safely with 0 token loss.
                </p>
              </div>

              {/* Ready-to-Sign Calldata Preview */}
              <div className="p-3 bg-[#080E1C] rounded-xl border border-[#16274D] text-[11px]">
                <div className="flex justify-between items-center text-slate-400 mb-1">
                  <span className="font-mono">Atomic Calldata (`TapeRouter.swap`):</span>
                  <span className="text-[10px] text-slate-500 font-mono">
                    Est Gas: {quote.estimatedGas} (~${quote.estimatedGasCostUsd.toFixed(4)})
                  </span>
                </div>
                <div className="font-mono text-slate-400 truncate bg-[#050912] p-2 rounded border border-[#101A30]">
                  {quote.calldata}
                </div>
              </div>
            </div>
          ) : (
            <div className="p-12 text-center text-slate-500 flex flex-col items-center justify-center space-y-2">
              <div className="w-6 h-6 border-2 border-[#00E5FF] border-t-transparent rounded-full animate-spin"></div>
              <span className="text-xs">Optimizing multi-stock convex routes across venues...</span>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
