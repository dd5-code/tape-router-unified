/**
 * UniswapX Dutch_V3 Orderflow Watcher & Zero-Inventory Filler Engine (Robinhood Chain 4663)
 *
 * Polls Uniswap's permissionless Orders API for open `Dutch_V3` orders on Chain 4663:
 *   https://api.uniswap.org/v2/orders?chainId=4663&orderStatus=open&orderType=Dutch_V3
 *
 * For each open order:
 *   1. Reads `ArbSys(0x64).arbBlockNumber() + 1` as the target Arbitrum Orbit execution block.
 *   2. Computes exact piecewise-linear `NonlinearDutchDecay` `requiredInput` & `requiredOutput`
 *      (applying `cosignerData.inputOverride` & `outputOverrides`).
 *   3. Quotes our permissionless `v3 + hooked v4` solver (`SolverServer` / `TapeRouterUnified`).
 *   4. Enforces `UNISWAPX_MIN_PROFIT_USD` (default $0.05) net profit after L2 gas via `LivePriceOracle`.
 *   5. Runs a pre-broadcast `eth_call` simulation of `TapeUniswapXFiller.executeFill` to prevent
 *      wasted gas on reverted fills when another filler wins the block.
 *   6. Broadcasts live transactions ONLY when `UNISWAPX_AUTO_EXECUTE=true`,
 *      `UNISWAPX_FILLER_PRIVATE_KEY`, and `TAPE_UNISWAPX_FILLER_ADDRESS` are all configured;
 *      otherwise runs strictly in read-only dry-run simulation mode.
 */

import {
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  fallback,
  formatUnits,
  getAddress,
  http,
  parseAbi,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  CONTRACT_ADDRESSES,
  ROBINHOOD_CHAIN,
  createRobinhoodClient,
  createRobinhoodWriteTransport,
} from './config.js';
import { LivePriceOracle } from './priceOracle.js';
import { resolveToken } from './tokens.js';
import { globalNonceManager } from './nonceManager.js';
import type { SolverServer } from './server.js';

export const UNISWAPX_ROBINHOOD_ADDRESSES = {
  V3_DUTCH_REACTOR: '0x000000007A1C8e570011EeDF86A2A35593013cBA' as Address,
  ORDER_QUOTER: '0x00000000a3db63Df9078cBF3dF88B4CAdD5a7F58' as Address,
  PERMIT2: '0x000000000022D473030F116dDEE9F6B43aC78BA3' as Address,
  ARB_SYS: '0x0000000000000000000000000000000000000064' as Address,
} as const;

const ARB_SYS_ABI = parseAbi([
  'function arbBlockNumber() external view returns (uint256)',
]);

const REACTOR_EXEC_ABI = parseAbi([
  'function executeWithCallback((bytes order, bytes sig) order, bytes callbackData) external payable',
]);

const FILLER_EXEC_ABI = parseAbi([
  'function executeFill(address reactor, (bytes order, bytes sig) order, bytes callbackData) external payable',
]);

export interface DutchV3Curve {
  relativeBlocks: number[] | string[];
  relativeAmounts: string[] | bigint[];
}

export interface DutchV3ApiOrder {
  type?: string;
  orderStatus?: string;
  orderHash: Hex;
  encodedOrder: Hex;
  signature: Hex;
  chainId?: number;
  swapper?: Address;
  startingBaseFee?: string;
  input: {
    token: Address;
    startAmount: string;
    maxAmount?: string;
    curve?: DutchV3Curve;
    adjustmentPerGweiBaseFee?: string;
  };
  outputs: Array<{
    token: Address;
    startAmount: string;
    minAmount?: string;
    recipient?: Address;
    curve?: DutchV3Curve;
    adjustmentPerGweiBaseFee?: string;
  }>;
  cosignerData?: {
    decayStartBlock?: number | string;
    exclusiveFiller?: Address;
    exclusivityOverrideBps?: number | string;
    inputOverride?: string;
    outputOverrides?: string[];
  };
  cosignature?: Hex;
  createdAt?: number;
}

export interface DecayedDutchV3Amounts {
  targetBlock: bigint;
  decayStartBlock: bigint;
  inputAmount: bigint;
  requiredOutput: bigint;
  outputToken: Address;
  inputToken: Address;
}

export interface FillOpportunity {
  orderHash: Hex;
  targetBlock: bigint;
  inputToken: Address;
  outputToken: Address;
  pair: string;
  routeSummary: string;
  inputAmount: bigint;
  inputAmountFormatted: string;
  requiredOutput: bigint;
  netRouterOut: bigint;
  l2GasCostUsd: number;
  l2GasCostOutUnits: bigint;
  netProfitOutUnits: bigint;
  netProfitUsd: number;
  spreadBps: number;
  meetsMinProfit: boolean;
  simulationOk: boolean;
  simulationError?: string;
  broadcastTxHash?: Hex;
}

export type BidStatus = 'WON' | 'BROADCAST' | 'MISSED_SIM' | 'UNPROFITABLE' | 'REVERTED_ONCHAIN';

export interface BidRecord {
  id: string;
  timestamp: string;
  orderHash: Hex;
  targetBlock: string;
  pair: string;
  routeSummary: string;
  inputAmountFormatted: string;
  spreadBps: number;
  l2GasCostUsd: number;
  netProfitUsd: number;
  status: BidStatus;
  reason?: string;
  txHash?: Hex;
}

export interface UniswapXDashboardStats {
  mode: 'LIVE_AUTO_EXECUTE' | 'DRY_RUN';
  fillerAddress: Address;
  executorAddress: Address;
  executorEthBalance: string;
  treasuryAddress: Address;
  routerAddress: Address;
  pollIntervalMs: number;
  minProfitUsd: number;
  startedAt: string;
  summary: {
    totalEvaluated: number;
    totalWon: number;
    totalBroadcast: number;
    totalMissedSim: number;
    totalUnprofitable: number;
    totalRevertedOnChain: number;
    winRatePct: number;
    realizedRevenueUsd: number;
    missedRevenueUsd: number;
    gasSpentUsd: number;
    avgWinningSpreadBps: number;
  };
  recentBids: BidRecord[];
}

/**
 * Computes UniswapX V3 `NonlinearDutchDecay` amount at `targetBlock` using exact
 * piecewise-linear interpolation between curve breakpoints (`relativeBlocks`, `relativeAmounts`).
 */
export function computeNonlinearDecayAmount(params: {
  startAmount: bigint;
  boundAmount: bigint; // maxAmount for input, minAmount for output
  isInput: boolean;
  decayStartBlock: bigint;
  targetBlock: bigint;
  curve?: DutchV3Curve;
}): bigint {
  const { startAmount, boundAmount, isInput, decayStartBlock, targetBlock, curve } = params;
  if (targetBlock <= decayStartBlock || !curve || !curve.relativeBlocks?.length) {
    return startAmount;
  }

  const elapsed = targetBlock - decayStartBlock;
  const relBlocks = curve.relativeBlocks.map((b) => BigInt(b));
  const relAmounts = curve.relativeAmounts.map((a) => BigInt(a));
  const len = Math.min(relBlocks.length, relAmounts.length);
  if (len === 0) return startAmount;

  let delta = 0n;
  if (elapsed >= relBlocks[len - 1]) {
    delta = relAmounts[len - 1];
  } else {
    let prevBlock = 0n;
    let prevAmount = 0n;
    for (let i = 0; i < len; i++) {
      const currBlock = relBlocks[i];
      const currAmount = relAmounts[i];
      if (elapsed <= currBlock) {
        const span = currBlock - prevBlock;
        if (span === 0n) {
          delta = currAmount;
        } else {
          delta = prevAmount + ((currAmount - prevAmount) * (elapsed - prevBlock)) / span;
        }
        break;
      }
      prevBlock = currBlock;
      prevAmount = currAmount;
    }
  }

  // UniswapX V3 convention: decayed = startAmount - delta (delta > 0 reduces output, delta < 0 increases input)
  const raw = startAmount - delta;
  if (isInput) {
    return raw > boundAmount && boundAmount > 0n ? boundAmount : raw < 0n ? 0n : raw;
  }
  return raw < boundAmount ? boundAmount : raw;
}

export class UniswapXDutchV3Watcher {
  private readonly client: PublicClient;
  private readonly walletClient?: WalletClient;
  private readonly oracle: LivePriceOracle;
  private readonly solver: SolverServer;
  private readonly fillerAddress: Address;
  private readonly executorAddress: Address;
  private readonly autoExecute: boolean;
  private readonly minProfitUsd: number;
  private readonly inFlightTtlMs: number;
  private readonly pollIntervalMs: number;
  private readonly ordersApiUrl: string;
  private timer: NodeJS.Timeout | null = null;
  private isPolling = false;
  private backoffMs = 0;
  private readonly seenOrderHashes = new Map<string, number>();
  private readonly inFlightOrders = new Map<string, number>();
  private readonly failedSimCooldown = new Map<string, number>();
  private readonly FAILED_SIM_COOLDOWN_MS = 60_000;
  private readonly startedAt = new Date().toISOString();
  private readonly recentBids: BidRecord[] = [];
  private readonly MAX_RECENT_BIDS = 200;
  private totalEvaluated = 0;
  private totalWon = 0;
  private totalBroadcast = 0;
  private totalMissedSim = 0;
  private totalUnprofitable = 0;
  private totalRevertedOnChain = 0;
  private realizedRevenueUsd = 0;
  private missedRevenueUsd = 0;
  private gasSpentUsd = 0;
  private winningSpreadBpsSum = 0;

  constructor(options: {
    solver: SolverServer;
    fillerAddress?: Address;
    executorPrivateKey?: Hex;
    autoExecute?: boolean;
    minProfitUsd?: number;
    inFlightTtlMs?: number;
    rpcUrl?: string;
    pollIntervalMs?: number;
    ordersApiUrl?: string;
  }) {
    const bmUrl = process.env.BLOCKMACHINE_RPC_URL?.trim();
    const bmKey = process.env.BLOCKMACHINE_API_KEY?.trim();
    const fallbackRpcUrl = options.rpcUrl || process.env.ROBINHOOD_RPC_URL || 'https://rpc.mainnet.chain.robinhood.com';
    this.client = createRobinhoodClient(options.rpcUrl);
    this.oracle = new LivePriceOracle(this.client);
    this.solver = options.solver;

    const configuredFiller = options.fillerAddress || (process.env.TAPE_UNISWAPX_FILLER_ADDRESS as Address | undefined);
    this.fillerAddress = getAddress(configuredFiller || CONTRACT_ADDRESSES.DEFAULT_TAPE_ROUTER);

    const rawPk = options.executorPrivateKey || (process.env.UNISWAPX_FILLER_PRIVATE_KEY as Hex | undefined);
    const wantsAutoExec =
      options.autoExecute !== undefined
        ? options.autoExecute
        : process.env.UNISWAPX_AUTO_EXECUTE === 'true';

    if (wantsAutoExec && rawPk && configuredFiller) {
      const account = privateKeyToAccount(rawPk);
      this.executorAddress = account.address;
      this.walletClient = createWalletClient({
        account,
        chain: ROBINHOOD_CHAIN,
        transport: createRobinhoodWriteTransport(options.rpcUrl),
      });
      void globalNonceManager.warmNonce(account.address, this.client);
      this.autoExecute = true;
    } else {
      this.executorAddress = getAddress(
        (process.env.TAPE_FILLER_EXECUTOR_ADDRESS as Address) ||
          '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
      );
      this.autoExecute = false;
    }

    this.minProfitUsd = options.minProfitUsd ?? Number(process.env.UNISWAPX_MIN_PROFIT_USD || 0.05);
    this.inFlightTtlMs = options.inFlightTtlMs ?? Number(process.env.UNISWAPX_INFLIGHT_TTL_MS || 30_000);
    this.pollIntervalMs = options.pollIntervalMs ?? Number(process.env.UNISWAPX_POLL_MS || 1_500);
    this.ordersApiUrl =
      options.ordersApiUrl ||
      'https://api.uniswap.org/v2/orders?chainId=4663&orderStatus=open&orderType=Dutch_V3';
  }

  public isAutoExecuteEnabled(): boolean {
    return this.autoExecute;
  }

  public start(): void {
    if (this.timer) return;
    console.log(
      `[UniswapXWatcher] Started Dutch_V3 watcher (mode=${this.autoExecute ? 'LIVE_AUTO_EXECUTE' : 'DRY_RUN'}, minProfitUsd=$${this.minProfitUsd.toFixed(2)}, poll=${this.pollIntervalMs}ms, filler=${this.fillerAddress})`
    );
    this.scheduleNext(100);
  }

  public stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(delayMs: number): void {
    this.timer = setTimeout(async () => {
      await this.pollOnce().catch((err) => {
        console.warn('[UniswapXWatcher] Poll cycle warning:', err?.message || err);
      });
      if (this.timer) {
        this.scheduleNext(this.pollIntervalMs + this.backoffMs);
      }
    }, delayMs);
  }

  /**
   * Reads `ArbSys(0x64).arbBlockNumber() + 1` (falls back to `eth_blockNumber + 1`).
   */
  public async getTargetL2Block(): Promise<bigint> {
    try {
      const arbBn = await this.client.readContract({
        address: UNISWAPX_ROBINHOOD_ADDRESSES.ARB_SYS,
        abi: ARB_SYS_ABI,
        functionName: 'arbBlockNumber',
      });
      return arbBn + 1n;
    } catch {
      const bn = await this.client.getBlockNumber();
      return bn + 1n;
    }
  }

  /**
   * Computes exact decayed input and required output for a `Dutch_V3` order at `targetBlock`.
   */
  public resolveOrderAtBlock(order: DutchV3ApiOrder, targetBlock: bigint): DecayedDutchV3Amounts {
    const decayStartBlock = BigInt(order.cosignerData?.decayStartBlock ?? targetBlock);

    const baseInStart = BigInt(order.input.startAmount);
    const inOverride = BigInt(order.cosignerData?.inputOverride || '0');
    const effectiveInStart = inOverride > 0n ? inOverride : baseInStart;
    const maxIn = BigInt(order.input.maxAmount || effectiveInStart.toString());

    const inputAmount = computeNonlinearDecayAmount({
      startAmount: effectiveInStart,
      boundAmount: maxIn,
      isInput: true,
      decayStartBlock,
      targetBlock,
      curve: order.input.curve,
    });

    const primaryOut = order.outputs[0];
    const baseOutStart = BigInt(primaryOut.startAmount);
    const outOverride = BigInt(order.cosignerData?.outputOverrides?.[0] || '0');
    const effectiveOutStart = outOverride > 0n ? outOverride : baseOutStart;
    const minOut = BigInt(primaryOut.minAmount || '0');

    const requiredOutput = computeNonlinearDecayAmount({
      startAmount: effectiveOutStart,
      boundAmount: minOut,
      isInput: false,
      decayStartBlock,
      targetBlock,
      curve: primaryOut.curve,
    });

    return {
      targetBlock,
      decayStartBlock,
      inputAmount,
      requiredOutput,
      inputToken: getAddress(order.input.token),
      outputToken: getAddress(primaryOut.token),
    };
  }

  /**
   * Executes one poll pass against Uniswap's permissionless Chain 4663 Dutch_V3 Orders API.
   */
  public async pollOnce(): Promise<FillOpportunity[]> {
    if (this.isPolling) return [];
    this.isPolling = true;
    const opportunities: FillOpportunity[] = [];

    try {
      const res = await fetch(this.ordersApiUrl, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(5_000),
      });

      if (res.status === 429) {
        this.backoffMs = Math.min(30_000, (this.backoffMs || 2_000) * 2);
        console.warn(`[UniswapXWatcher] Orders API 429 rate-limited — backing off +${this.backoffMs}ms`);
        return [];
      }
      this.backoffMs = 0;

      if (!res.ok) return [];
      const payload = (await res.json()) as { orders?: DutchV3ApiOrder[] };
      const orders = Array.isArray(payload?.orders) ? payload.orders : [];
      if (orders.length === 0) return [];

      const targetBlock = await this.getTargetL2Block();
      const now = Date.now();

      for (const order of orders) {
        if (!order?.orderHash || !order?.input?.token || !order?.outputs?.length) continue;

        // Filter out stale/expired zombie orders stuck as "open" on Uniswap's Orders API
        const decayStart = order.cosignerData?.decayStartBlock
          ? BigInt(order.cosignerData.decayStartBlock)
          : undefined;
        if (decayStart !== undefined && targetBlock > decayStart && targetBlock - decayStart > 50_000n) {
          continue;
        }
        const nowSec = Math.floor(now / 1000);
        if (order.createdAt && nowSec - Number(order.createdAt) > 3_600) {
          continue;
        }

        // Skip if order is already in-flight (prevents duplicate submissions)
        const inFlightTs = this.inFlightOrders.get(order.orderHash);
        if (inFlightTs && now - inFlightTs < this.inFlightTtlMs) continue;

        // Skip stale unfillable orders that recently reverted on eth_call (60s cooldown)
        const failTs = this.failedSimCooldown.get(order.orderHash);
        if (failTs && now - failTs < this.FAILED_SIM_COOLDOWN_MS) continue;

        // Skip if evaluated within the last 1,000ms
        const lastSeen = this.seenOrderHashes.get(order.orderHash);
        if (lastSeen && now - lastSeen < 1_000) continue;
        this.seenOrderHashes.set(order.orderHash, now);

        const opp = await this.evaluateOrder(order, targetBlock).catch(() => null);
        if (opp) {
          opportunities.push(opp);
          if (!opp.simulationOk && opp.meetsMinProfit) {
            this.failedSimCooldown.set(order.orderHash, now);
          }
          if (opp.meetsMinProfit && (opp.simulationOk || !failTs)) {
            console.log(
              `[UNISWAPX_FILL_OPPORTUNITY] ${JSON.stringify({
                mode: this.autoExecute ? 'LIVE_AUTO_EXECUTE' : 'DRY_RUN',
                orderHash: opp.orderHash,
                targetBlock: opp.targetBlock.toString(),
                inputToken: opp.inputToken,
                outputToken: opp.outputToken,
                inputAmount: opp.inputAmount.toString(),
                requiredOutput: opp.requiredOutput.toString(),
                netRouterOut: opp.netRouterOut.toString(),
                l2GasCostUsd: Number(opp.l2GasCostUsd.toFixed(5)),
                netProfitUsd: Number(opp.netProfitUsd.toFixed(4)),
                minProfitUsd: this.minProfitUsd,
                meetsMinProfit: opp.meetsMinProfit,
                spreadBps: Number(opp.spreadBps.toFixed(2)),
                simulationOk: opp.simulationOk,
                simulationError: opp.simulationError,
                broadcastTxHash: opp.broadcastTxHash,
              })}`
            );
          }
        }
      }

      // Prune stale deduplication caches
      for (const [h, ts] of this.seenOrderHashes.entries()) {
        if (now - ts > 60_000) this.seenOrderHashes.delete(h);
      }
      for (const [h, ts] of this.inFlightOrders.entries()) {
        if (now - ts > this.inFlightTtlMs) this.inFlightOrders.delete(h);
      }
      for (const [h, ts] of this.failedSimCooldown.entries()) {
        if (now - ts > this.FAILED_SIM_COOLDOWN_MS) this.failedSimCooldown.delete(h);
      }

      return opportunities;
    } finally {
      this.isPolling = false;
    }
  }

  /**
   * Evaluates a single Dutch_V3 order against our live `v3 + hooked v4` optimizer,
   * enforces `minProfitUsd`, simulates `executeFill` via read-only `eth_call`,
   * and broadcasts if `UNISWAPX_AUTO_EXECUTE=true` and simulation succeeds.
   */
  public async evaluateOrder(
    order: DutchV3ApiOrder,
    targetBlock: bigint
  ): Promise<FillOpportunity | null> {
    const resolved = this.resolveOrderAtBlock(order, targetBlock);
    if (resolved.inputAmount === 0n || resolved.requiredOutput === 0n) return null;

    // 1. Quote our live v3 + hooked v4 solver
    const quote = await this.solver.handleQuoteRequest({
      tokenIn: resolved.inputToken,
      tokenOut: resolved.outputToken,
      amountIn: resolved.inputAmount.toString(),
      caller: this.fillerAddress,
      recipient: this.fillerAddress,
      userAddress: this.fillerAddress,
      slippageBps: 50,
      useUnified: true,
    });

    if (!quote.routeSteps?.length || quote.routeSummary === 'None') return null;

    const netRouterOut = BigInt(quote.netUserOut);

    // 2. Estimate L2 gas cost in USD and convert to output token base units via LivePriceOracle
    const gasEstimateUnits = 700_000; // Reactor + Permit2 + TapeRouterUnified hybrid v3+v4
    const gasQuote = await this.oracle.computeGasCostUsd(gasEstimateUnits);
    const [inTokenInfo, outTokenInfo] = await Promise.all([
      resolveToken(resolved.inputToken, this.client).catch(() => undefined),
      resolveToken(resolved.outputToken, this.client).catch(() => undefined),
    ]);
    const inDecimals = inTokenInfo?.decimals ?? 18;
    const outDecimals = outTokenInfo?.decimals ?? 18;
    const inSym = inTokenInfo?.symbol ?? `${resolved.inputToken.slice(0, 6)}..`;
    const outSym =
      resolved.outputToken === '0x0000000000000000000000000000000000000000'
        ? 'ETH'
        : outTokenInfo?.symbol ?? `${resolved.outputToken.slice(0, 6)}..`;
    const pair = `${inSym} -> ${outSym}`;
    const inputAmountFormatted = `${Number(formatUnits(resolved.inputAmount, inDecimals)).toLocaleString('en-US', {
      maximumFractionDigits: 4,
    })} ${inSym}`;
    const routeSummary = quote.routeSummary || 'TapeRouterUnified';

    let outPriceUsd = 0;
    try {
      outPriceUsd = await this.oracle.getTokenPriceUsd(resolved.outputToken);
    } catch {
      outPriceUsd = 0;
    }

    const l2GasCostOutUnits =
      outPriceUsd > 0
        ? BigInt(Math.ceil((gasQuote.gasCostUsd / outPriceUsd) * 10 ** outDecimals))
        : 0n;

    const netProfitOutUnits = netRouterOut - resolved.requiredOutput - l2GasCostOutUnits;
    const netProfitUsd =
      outPriceUsd > 0
        ? Number(formatUnits(netProfitOutUnits, outDecimals)) * outPriceUsd
        : 0;
    const spreadBps =
      resolved.requiredOutput > 0n
        ? (Number(netProfitOutUnits) / Number(resolved.requiredOutput)) * 10_000
        : 0;
    // Reject broken/spam memecoin pool quotes (> 50% implied risk-free arb is a quoter artifact)
    if (!Number.isFinite(spreadBps) || !Number.isFinite(netProfitUsd) || spreadBps > 5_000) {
      return null;
    }
    const meetsMinProfit = netProfitOutUnits > 0n && netProfitUsd >= this.minProfitUsd;

    // 3. Mandatory pre-broadcast eth_call simulation when net profit >= minProfitUsd
    let simulationOk = false;
    let simulationError: string | undefined;
    let broadcastTxHash: Hex | undefined;

    const packedPlan = quote.unifiedPlan;
    const planSig = quote.unifiedSignature || quote.quoteSignature;
    if (meetsMinProfit && packedPlan && planSig) {
      const callbackData = encodeAbiParameters(
        [{ type: 'bytes' }, { type: 'bytes' }],
        [packedPlan, planSig]
      );
      const signedOrder = { order: order.encodedOrder, sig: order.signature };
      const useFillerAdapter = Boolean(process.env.TAPE_UNISWAPX_FILLER_ADDRESS || this.autoExecute);

      try {
        if (useFillerAdapter) {
          const data = encodeFunctionData({
            abi: FILLER_EXEC_ABI,
            functionName: 'executeFill',
            args: [UNISWAPX_ROBINHOOD_ADDRESSES.V3_DUTCH_REACTOR, signedOrder, callbackData],
          });
          await this.client.call({
            account: this.executorAddress,
            to: this.fillerAddress,
            data,
          });
          simulationOk = true;

          // 4. Live execution broadcaster (strictly gated by UNISWAPX_AUTO_EXECUTE=true + key + eth_call pass)
          if (this.autoExecute && this.walletClient?.account) {
            this.inFlightOrders.set(order.orderHash, Date.now());
            try {
              broadcastTxHash = await globalNonceManager.sendTransactionSerialized({
                walletClient: this.walletClient as any,
                publicClient: this.client,
                chain: ROBINHOOD_CHAIN,
                to: this.fillerAddress,
                data,
                gas: 950_000n,
              });
              console.log(
                `[UNISWAPX_FILL_BROADCAST] orderHash=${order.orderHash} txHash=${broadcastTxHash} netProfitUsd=$${netProfitUsd.toFixed(4)}`
              );
            } catch (txErr: any) {
              simulationError = `Broadcast failed: ${txErr?.shortMessage || txErr?.message}`;
              console.warn(`[UNISWAPX_FILL_BROADCAST_ERROR] orderHash=${order.orderHash}: ${simulationError}`);
            }
          }
        } else {
          const data = encodeFunctionData({
            abi: REACTOR_EXEC_ABI,
            functionName: 'executeWithCallback',
            args: [signedOrder, callbackData],
          });
          await this.client.call({
            account: this.fillerAddress,
            to: UNISWAPX_ROBINHOOD_ADDRESSES.V3_DUTCH_REACTOR,
            data,
          });
          simulationOk = true;
        }
      } catch (err: any) {
        simulationOk = false;
        simulationError = err?.shortMessage || err?.message || 'eth_call reverted';
      }
    }

    // Record telemetry for live dashboard
    const status: BidStatus = broadcastTxHash
      ? 'BROADCAST'
      : !meetsMinProfit
        ? 'UNPROFITABLE'
        : simulationOk
          ? 'BROADCAST'
          : 'MISSED_SIM';

    const bidRec: BidRecord = {
      id: `${order.orderHash.slice(0, 10)}-${targetBlock.toString()}`,
      timestamp: new Date().toISOString(),
      orderHash: order.orderHash,
      targetBlock: targetBlock.toString(),
      pair,
      routeSummary,
      inputAmountFormatted,
      spreadBps: Number(spreadBps.toFixed(2)),
      l2GasCostUsd: Number(gasQuote.gasCostUsd.toFixed(5)),
      netProfitUsd: Number(netProfitUsd.toFixed(4)),
      status,
      reason: broadcastTxHash
        ? 'Submitted on-chain — awaiting confirmation'
        : !meetsMinProfit
          ? `Below $${this.minProfitUsd.toFixed(2)} min profit`
          : simulationOk
            ? 'Dry-run simulation passed (auto-exec off)'
            : simulationError || 'Reverted in eth_call ($0 gas spent)',
      txHash: broadcastTxHash,
    };

    this.totalEvaluated++;
    if (status === 'BROADCAST' && broadcastTxHash) {
      this.totalBroadcast++;
      this.gasSpentUsd += gasQuote.gasCostUsd;
      // Track on-chain confirmation asynchronously
      void this.confirmBroadcastReceipt(broadcastTxHash, bidRec, netProfitUsd, spreadBps);
    } else if (status === 'MISSED_SIM') {
      this.totalMissedSim++;
      if (Number.isFinite(netProfitUsd) && netProfitUsd > 0 && netProfitUsd < 100_000) {
        this.missedRevenueUsd += netProfitUsd;
      }
    } else if (status === 'UNPROFITABLE') {
      this.totalUnprofitable++;
    }

    this.recentBids.unshift(bidRec);
    if (this.recentBids.length > this.MAX_RECENT_BIDS) {
      this.recentBids.pop();
    }

    return {
      orderHash: order.orderHash,
      targetBlock,
      inputToken: resolved.inputToken,
      outputToken: resolved.outputToken,
      pair,
      routeSummary,
      inputAmount: resolved.inputAmount,
      inputAmountFormatted,
      requiredOutput: resolved.requiredOutput,
      netRouterOut,
      l2GasCostUsd: gasQuote.gasCostUsd,
      l2GasCostOutUnits,
      netProfitOutUnits,
      netProfitUsd,
      spreadBps,
      meetsMinProfit,
      simulationOk,
      simulationError,
      broadcastTxHash,
    };
  }

  private async confirmBroadcastReceipt(
    txHash: Hex,
    record: BidRecord,
    estProfitUsd: number,
    spreadBps: number
  ): Promise<void> {
    try {
      const rcpt = await this.client.waitForTransactionReceipt({ hash: txHash, timeout: 20_000 });
      if (rcpt.status === 'success') {
        record.status = 'WON';
        record.reason = `Filled on-chain (gas ${rcpt.gasUsed.toString()}) — 100% profit swept to Safe`;
        this.totalWon++;
        if (Number.isFinite(estProfitUsd) && estProfitUsd > 0) {
          this.realizedRevenueUsd += estProfitUsd;
        }
        if (Number.isFinite(spreadBps)) {
          this.winningSpreadBpsSum += spreadBps;
        }
        console.log(
          `[UNISWAPX_FILL_WON] orderHash=${record.orderHash} txHash=${txHash} realizedProfitUsd=$${estProfitUsd.toFixed(4)} gasUsed=${rcpt.gasUsed.toString()}`
        );
      } else {
        record.status = 'REVERTED_ONCHAIN';
        record.reason = 'Tx reverted on-chain (another filler won the block)';
        this.totalRevertedOnChain++;
      }
    } catch {
      // Keep as BROADCAST if confirmation timed out
    }
  }

  public async getDashboardStats(): Promise<UniswapXDashboardStats> {
    let executorEthBalance = '0.0000';
    try {
      const bal = await this.client.getBalance({ address: this.executorAddress });
      executorEthBalance = Number(formatUnits(bal, 18)).toFixed(5);
    } catch {
      executorEthBalance = 'unavailable';
    }

    const contested = this.totalWon + this.totalMissedSim + this.totalRevertedOnChain;
    const winRatePct = contested > 0 ? Number(((this.totalWon / contested) * 100).toFixed(1)) : 0;
    const avgWinningSpreadBps =
      this.totalWon > 0 ? Number((this.winningSpreadBpsSum / this.totalWon).toFixed(2)) : 0;

    return {
      mode: this.autoExecute ? 'LIVE_AUTO_EXECUTE' : 'DRY_RUN',
      fillerAddress: this.fillerAddress,
      executorAddress: this.executorAddress,
      executorEthBalance,
      treasuryAddress: '0xAe5183f6b766719F18a3B3Bd01D6bCEfA5BacBE3',
      routerAddress: CONTRACT_ADDRESSES.DEFAULT_TAPE_ROUTER,
      pollIntervalMs: this.pollIntervalMs,
      minProfitUsd: this.minProfitUsd,
      startedAt: this.startedAt,
      summary: {
        totalEvaluated: this.totalEvaluated,
        totalWon: this.totalWon,
        totalBroadcast: this.totalBroadcast,
        totalMissedSim: this.totalMissedSim,
        totalUnprofitable: this.totalUnprofitable,
        totalRevertedOnChain: this.totalRevertedOnChain,
        winRatePct,
        realizedRevenueUsd: Number(this.realizedRevenueUsd.toFixed(4)),
        missedRevenueUsd: Number(this.missedRevenueUsd.toFixed(4)),
        gasSpentUsd: Number(this.gasSpentUsd.toFixed(4)),
        avgWinningSpreadBps,
      },
      recentBids: this.recentBids,
    };
  }
}
