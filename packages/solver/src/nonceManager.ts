/**
 * Shared Per-Address Serialized Nonce Manager
 *
 * Ensures concurrent workers sharing the same broadcaster EOA (e.g. `UniswapXDutchV3Watcher`)
 * falling back to `UNISWAPX_FILLER_PRIVATE_KEY` alongside `UniswapXDutchV3Watcher`)
 * never collide on nonces or broadcast out-of-order transactions.
 *
 * Hot-path latency optimization:
 *   - Caches `nextNonce` per address (warmed on startup via `warmNonce`) so
 *     `sendTransactionSerialized` performs ZERO pre-broadcast RPC round-trips
 *     (`eth_getTransactionCount`, `eth_gasPrice`, `eth_estimateGas` are all skipped).
 *   - Uses safe Arbitrum Orbit EIP-1559 caps (`maxFeePerGas = 0.10 gwei`, 5x normal
 *     0.02 gwei baseFee; EIP-1559 only charges actual block baseFee) and safe gas
 *     ceilings (Arbitrum only charges actual gas used).
 */

import {
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
} from 'viem';

interface AddressNonceState {
  chain: Promise<void>;
  nextNonce: number | null;
}

const DEFAULT_ARB_MAX_FEE_PER_GAS = 100_000_000n; // 0.10 gwei (5x normal 0.02 gwei baseFee; only pays actual baseFee)
const DEFAULT_ARB_PRIORITY_FEE = 1_000_000n;      // 0.001 gwei

export class NonceManager {
  private states = new Map<string, AddressNonceState>();

  private getState(address: Address): AddressNonceState {
    const key = address.toLowerCase();
    let state = this.states.get(key);
    if (!state) {
      state = { chain: Promise.resolve(), nextNonce: null };
      this.states.set(key, state);
    }
    return state;
  }

  /**
   * Pre-warms cached pending nonce on startup so the first live broadcast requires 0 pre-flight RPC calls.
   */
  public async warmNonce(address: Address, publicClient: PublicClient): Promise<number | null> {
    const state = this.getState(address);
    try {
      const rpcPending = await publicClient
        .getTransactionCount({ address, blockTag: 'pending' })
        .catch(() => publicClient.getTransactionCount({ address, blockTag: 'latest' }));
      state.nextNonce = rpcPending;
      return rpcPending;
    } catch {
      return null;
    }
  }

  /**
   * Acquires an exclusive per-address async mutex lock, executes `fn`, and releases.
   */
  public async withLock<T>(address: Address, fn: () => Promise<T>): Promise<T> {
    const state = this.getState(address);
    let release!: () => void;
    const prev = state.chain;
    state.chain = new Promise<void>((resolve) => {
      release = resolve;
    });

    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Resets cached nonce for `address` (called automatically on send errors so the
   * next call re-syncs from RPC `pending` state).
   */
  public reset(address: Address): void {
    const state = this.getState(address);
    if (state) state.nextNonce = null;
  }

  /**
   * Zero-preflight serialized transaction broadcast with cached monotonic nonce
   * and safe Arbitrum Orbit EIP-1559 fee caps.
   */
  public async sendTransactionSerialized(params: {
    walletClient: WalletClient<Transport, Chain, Account>;
    publicClient: PublicClient;
    chain: Chain;
    to: Address;
    data: Hex;
    gas?: bigint;
    value?: bigint;
  }): Promise<Hex> {
    const { walletClient, publicClient, chain, to, data, gas, value } = params;
    const account = walletClient.account;
    const state = this.getState(account.address);

    return this.withLock(account.address, async () => {
      const sendWithNonce = async (nonce: number): Promise<Hex> => {
        const finalGas = gas && gas > 1_200_000n ? gas : 1_500_000n;
        if (typeof (account as any).signTransaction === 'function') {
          const serializedTransaction = await (account as any).signTransaction({
            chainId: chain.id,
            type: 'eip1559',
            to,
            data,
            gas: finalGas,
            maxFeePerGas: DEFAULT_ARB_MAX_FEE_PER_GAS,
            maxPriorityFeePerGas: DEFAULT_ARB_PRIORITY_FEE,
            nonce,
            value: value ?? 0n,
          });
          return await walletClient.sendRawTransaction({ serializedTransaction });
        }
        return await walletClient.sendTransaction({
          account,
          chain,
          to,
          data,
          gas: finalGas,
          maxFeePerGas: DEFAULT_ARB_MAX_FEE_PER_GAS,
          maxPriorityFeePerGas: DEFAULT_ARB_PRIORITY_FEE,
          nonce,
          ...(value !== undefined ? { value } : {}),
        });
      };

      try {
        let nonce = state.nextNonce;
        if (nonce === null) {
          nonce = await publicClient
            .getTransactionCount({ address: account.address, blockTag: 'pending' })
            .catch(() =>
              publicClient.getTransactionCount({ address: account.address, blockTag: 'latest' })
            );
        }

        try {
          const txHash = await sendWithNonce(nonce);
          state.nextNonce = nonce + 1;
          return txHash;
        } catch (firstErr: any) {
          const msg = String(
            firstErr?.details || firstErr?.cause?.details || firstErr?.shortMessage || firstErr?.message || ''
          );
          if (!msg.toLowerCase().includes('nonce too low')) {
            throw firstErr;
          }
          // Parse exact on-chain nonce from sequencer error ("... tx: 50 state: 51") with 0 RPC calls
          const stateMatch = msg.match(/state:\s*(\d+)/i);
          const freshNonce = stateMatch
            ? Number(stateMatch[1])
            : await publicClient
                .getTransactionCount({ address: account.address, blockTag: 'pending' })
                .catch(() =>
                  publicClient.getTransactionCount({ address: account.address, blockTag: 'latest' })
                );
          const txHash = await sendWithNonce(freshNonce);
          state.nextNonce = freshNonce + 1;
          return txHash;
        }
      } catch (err) {
        // Force fresh RPC pending nonce sync on next attempt
        state.nextNonce = null;
        throw err;
      }
    });
  }
}

export const globalNonceManager = new NonceManager();
