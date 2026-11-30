import { encodeAbiParameters, type Address, type Hex } from 'viem';

export interface HookDataContext {
  hookAddress: Address;
  sender: Address;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  deadline?: bigint;
  referralCode?: Hex;
}

export type HookDataEncoderFn = (ctx: HookDataContext) => Hex;

/**
 * Pluggable per-hook `hookData` encoder registry for Uniswap v4 pools.
 * Supports dynamic-fee hooks, IMsgSender-aware hooks, and launchpad/RWA hook schemas.
 */
export class HookDataBuilder {
  private readonly encoders = new Map<string, HookDataEncoderFn>();

  constructor() {
    // Default schema for VolatilePairHook & dynamic-fee hooks: encode (address sender)
    this.register('0x987e330f00b79864a07fe81dfac344d0078abcc0', (ctx) =>
      encodeAbiParameters([{ type: 'address' }], [ctx.sender])
    );

    // Dynamic-fee surge hook (45 live pools on Robinhood Chain): encode (address sender, uint256 deadline)
    this.register('0x4e3468951d49f2eea976ed0d6e75ffcb44a9a544', (ctx) =>
      encodeAbiParameters(
        [{ type: 'address' }, { type: 'uint256' }],
        [ctx.sender, ctx.deadline ?? BigInt(Math.floor(Date.now() / 1000) + 300)]
      )
    );

    // Custom curve / launchpad hooks (0x2c668601..., 0x8e1bf182...): encode (address sender, bytes32 ref)
    const launchpadEncoder: HookDataEncoderFn = (ctx) =>
      encodeAbiParameters(
        [{ type: 'address' }, { type: 'bytes32' }],
        [
          ctx.sender,
          ctx.referralCode ??
            ('0x0000000000000000000000000000000000000000000000000000000000000000' as Hex),
        ]
      );
    this.register('0x2c668601193e4a081dd82604785e436aff6a2acc', launchpadEncoder);
    this.register('0x8e1bf182a2a1fedf9850379127d4535f18ea68cc', launchpadEncoder);
  }

  public register(hookAddress: string, encoder: HookDataEncoderFn): void {
    this.encoders.set(hookAddress.toLowerCase(), encoder);
  }

  public hasCustomEncoder(hookAddress: Address): boolean {
    return this.encoders.has(hookAddress.toLowerCase());
  }

  public buildHookData(ctx: HookDataContext): Hex {
    const low = ctx.hookAddress.toLowerCase();
    if (low === '0x0000000000000000000000000000000000000000') {
      return '0x';
    }
    const fn = this.encoders.get(low);
    return fn ? fn(ctx) : '0x';
  }
}

export const globalHookDataBuilder = new HookDataBuilder();
