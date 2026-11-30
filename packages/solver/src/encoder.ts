import { concat, encodeAbiParameters, encodeFunctionData, numberToHex, padHex, parseAbi, toHex, type Address, type Hex } from 'viem';
import { TAPE_ROUTER_ABI } from './config.js';
import type { TapeRouteStep, TapeRouterSwapParams } from './types.js';

export function encodeTapeRouterSwap(params: TapeRouterSwapParams): Hex {
  const defaultDeadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
  if (params.quotedUserOut !== undefined) {
    return encodeFunctionData({
      abi: TAPE_ROUTER_ABI,
      functionName: 'swapV27',
      args: [
        {
          tokenIn: params.tokenIn,
          tokenOut: params.tokenOut,
          amountIn: params.amountIn,
          minBaselineOut: params.minBaselineOut,
          minUserOut: params.minUserOut,
          quotedUserOut: params.quotedUserOut,
          partnerTreasury: params.partnerTreasury,
          routes: params.routes,
          nonce: params.nonce ?? 0n,
          deadline: params.deadline ?? defaultDeadline,
          quoteSignature: params.quoteSignature ?? '0x',
        },
      ],
    });
  }

  return encodeFunctionData({
    abi: TAPE_ROUTER_ABI,
    functionName: 'swap',
    args: [
      {
        ...params,
        nonce: params.nonce ?? 0n,
        deadline: params.deadline ?? defaultDeadline,
        quoteSignature: params.quoteSignature ?? '0x',
      },
    ],
  });
}

export function encodeTapeRouterSwapCompact(params: TapeRouterSwapParams & { quotedUserOut: bigint }): Hex {
  const defaultDeadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
  const nonce = params.nonce ?? 0n;
  const deadline = params.deadline ?? defaultDeadline;
  let sig = params.quoteSignature ?? ('0x' + '00'.repeat(65));
  if (sig.length !== 132) {
    sig = ('0x' + '00'.repeat(65)) as Hex;
  }

  let payload = concat([
    params.tokenIn,
    params.tokenOut,
    padHex(toHex(params.amountIn), { size: 32 }),
    padHex(toHex(params.minBaselineOut), { size: 32 }),
    padHex(toHex(params.minUserOut), { size: 32 }),
    padHex(toHex(params.quotedUserOut), { size: 32 }),
    params.partnerTreasury,
    padHex(toHex(nonce), { size: 32 }),
    padHex(toHex(deadline), { size: 32 }),
    sig as Hex,
    numberToHex(params.routes.length, { size: 1 }),
  ]);

  for (const step of params.routes) {
    const callDataHex = step.callData;
    const callDataBytesLen = (callDataHex.length - 2) / 2;
    payload = concat([
      payload,
      step.target,
      step.approvalToken,
      padHex(toHex(step.approvalAmount), { size: 32 }),
      numberToHex(callDataBytesLen, { size: 2 }),
      callDataHex,
    ]);
  }

  return encodeFunctionData({
    abi: TAPE_ROUTER_ABI,
    functionName: 'swapCompact',
    args: [payload],
  });
}

export function encodeTapeRouterRebalanceBasket(params: {
  inputs: { tokenIn: Address; amountIn: bigint }[];
  legs: { tokenOut: Address; minBaselineOut: bigint; minUserOut: bigint }[];
  partnerTreasury: Address;
  partnerFeeBps?: bigint | number;
  routes: TapeRouteStep[];
  nonce?: bigint;
  deadline?: bigint;
  quoteSignature?: Hex;
}): Hex {
  const defaultDeadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
  return encodeFunctionData({
    abi: TAPE_ROUTER_ABI,
    functionName: 'swapRebalanceBasket',
    args: [
      {
        ...params,
        partnerFeeBps: BigInt(params.partnerFeeBps ?? 0),
        nonce: params.nonce ?? 0n,
        deadline: params.deadline ?? defaultDeadline,
        quoteSignature: params.quoteSignature ?? '0x',
      },
    ],
  });
}

/**
 * Builds standard Uniswap v3 / SwapRouter02 exactInputSingle calldata (selector 0x04e45aaf)
 */
export function encodeUniswapV3ExactInputSingle(
  tokenIn: Address,
  tokenOut: Address,
  fee: number,
  recipient: Address,
  amountIn: bigint,
  amountOutMinimum: bigint
): Hex {
  const v3RouterAbi = [
    {
      type: 'function',
      name: 'exactInputSingle',
      inputs: [
        {
          name: 'params',
          type: 'tuple',
          components: [
            { name: 'tokenIn', type: 'address' },
            { name: 'tokenOut', type: 'address' },
            { name: 'fee', type: 'uint24' },
            { name: 'recipient', type: 'address' },
            { name: 'amountIn', type: 'uint256' },
            { name: 'amountOutMinimum', type: 'uint256' },
            { name: 'sqrtPriceLimitX96', type: 'uint160' },
          ],
        },
      ],
      outputs: [{ name: 'amountOut', type: 'uint256' }],
      stateMutability: 'payable',
    },
  ] as const;

  return encodeFunctionData({
    abi: v3RouterAbi,
    functionName: 'exactInputSingle',
    args: [
      {
        tokenIn,
        tokenOut,
        fee,
        recipient,
        amountIn,
        amountOutMinimum,
        sqrtPriceLimitX96: 0n,
      },
    ],
  });
}

/**
 * Builds UniversalRouter execute calldata for Uniswap v4 exact input single swap (Command 0x10 = V4_SWAP)
 */
export function encodeUniversalRouterV4Swap(
  tokenIn: Address,
  tokenOut: Address,
  fee: number,
  tickSpacing: number,
  hooks: Address,
  amountIn: bigint,
  amountOutMinimum: bigint,
  recipient: Address,
  deadline?: bigint
): Hex {
  const [currency0, currency1] =
    tokenIn.toLowerCase() < tokenOut.toLowerCase()
      ? [tokenIn, tokenOut]
      : [tokenOut, tokenIn];
  const zeroForOne = tokenIn.toLowerCase() === currency0.toLowerCase();

  // Action IDs:
  // SWAP_EXACT_IN_SINGLE = 0x06
  // SETTLE_ALL = 0x0c
  // TAKE_ALL = 0x0f
  const actions: Hex = '0x060c0f';

  const swapParams = encodeAbiParameters(
    [
      {
        name: 'params',
        type: 'tuple',
        components: [
          {
            name: 'poolKey',
            type: 'tuple',
            components: [
              { name: 'currency0', type: 'address' },
              { name: 'currency1', type: 'address' },
              { name: 'fee', type: 'uint24' },
              { name: 'tickSpacing', type: 'int24' },
              { name: 'hooks', type: 'address' },
            ],
          },
          { name: 'zeroForOne', type: 'bool' },
          { name: 'amountIn', type: 'uint128' },
          { name: 'amountOutMinimum', type: 'uint128' },
          { name: 'hookData', type: 'bytes' },
        ],
      },
    ],
    [
      {
        poolKey: {
          currency0,
          currency1,
          fee,
          tickSpacing,
          hooks,
        },
        zeroForOne,
        amountIn,
        amountOutMinimum,
        hookData: '0x',
      },
    ]
  );

  const settleParams = encodeAbiParameters(
    [
      { name: 'currency', type: 'address' },
      { name: 'maxAmount', type: 'uint256' },
    ],
    [tokenIn, amountIn]
  );

  const takeParams = encodeAbiParameters(
    [
      { name: 'currency', type: 'address' },
      { name: 'minAmount', type: 'uint256' },
    ],
    [tokenOut, amountOutMinimum]
  );

  const v4SwapInput = encodeAbiParameters(
    [
      { name: 'actions', type: 'bytes' },
      { name: 'params', type: 'bytes[]' },
    ],
    [actions, [swapParams, settleParams, takeParams]]
  );

  const commands: Hex = '0x10'; // V4_SWAP
  const inputs: Hex[] = [v4SwapInput];
  const execDeadline = deadline ?? BigInt(Math.floor(Date.now() / 1000) + 1800);

  return encodeFunctionData({
    abi: parseAbi([
      'function execute(bytes commands, bytes[] inputs, uint256 deadline) external payable',
    ]),
    functionName: 'execute',
    args: [commands, inputs, execDeadline],
  });
}

export interface UnifiedInputLeg {
  tokenIn: Address;
  amountIn: bigint;
}

export interface UnifiedOutputLeg {
  tokenOut: Address;
  minBaselineOut: bigint;
  minUserOut: bigint;
  quotedUserOut: bigint;
}

export interface UnifiedRouteStep {
  actionOpcode: number;
  target: Address;
  approvalToken: Address;
  approvalAmount: bigint;
  callData: Hex;
}

export interface UnifiedPlanParams {
  sender: Address;
  partnerTreasury: Address;
  partnerFeeBps?: number;
  nonce?: bigint;
  deadline?: bigint;
  inputs: UnifiedInputLeg[];
  outputs: UnifiedOutputLeg[];
  steps: UnifiedRouteStep[];
  signature?: Hex;
}

export function encodeTapeRouterUnifiedPlan(params: UnifiedPlanParams): {
  packedPlan: Hex;
  signature: Hex;
} {
  const partnerFeeBps = params.partnerFeeBps ?? 0;
  const nonce = params.nonce ?? 0n;
  const deadline = params.deadline ?? BigInt(Math.floor(Date.now() / 1000) + 1800);
  let sig = params.signature ?? ('0x' + '00'.repeat(65) as Hex);
  if (sig.length !== 132) {
    sig = ('0x' + '00'.repeat(65)) as Hex;
  }

  // Header: 57 bytes (20 + 20 + 2 + 8 + 4 + 1 + 1 + 1)
  const header = concat([
    params.sender,
    params.partnerTreasury,
    numberToHex(partnerFeeBps, { size: 2 }),
    padHex(toHex(nonce), { size: 8 }),
    padHex(toHex(Number(deadline)), { size: 4 }),
    numberToHex(params.inputs.length, { size: 1 }),
    numberToHex(params.outputs.length, { size: 1 }),
    numberToHex(params.steps.length, { size: 1 }),
  ]);

  // Inputs: 36 bytes each (20 + 16)
  const inputParts: Hex[] = [];
  for (const inp of params.inputs) {
    inputParts.push(concat([
      inp.tokenIn,
      padHex(toHex(inp.amountIn), { size: 16 }),
    ]));
  }

  // Outputs: 68 bytes each (20 + 16 + 16 + 16)
  const outputParts: Hex[] = [];
  for (const out of params.outputs) {
    outputParts.push(concat([
      out.tokenOut,
      padHex(toHex(out.minBaselineOut), { size: 16 }),
      padHex(toHex(out.minUserOut), { size: 16 }),
      padHex(toHex(out.quotedUserOut), { size: 16 }),
    ]));
  }

  // Steps: supports both ultra-compact (3B / 23B) and standard (59B) step headers
  const FLAG_COMPACT_STEP = 0x80;
  const FLAG_CANONICAL_PM = 0x40;
  const stepParts: Hex[] = [];
  for (const step of params.steps) {
    const callDataLen = (step.callData.length - 2) / 2;
    if ((step.actionOpcode & FLAG_COMPACT_STEP) !== 0) {
      if ((step.actionOpcode & FLAG_CANONICAL_PM) !== 0) {
        stepParts.push(concat([
          numberToHex(step.actionOpcode, { size: 1 }),
          numberToHex(callDataLen, { size: 2 }),
          step.callData,
        ]));
      } else {
        stepParts.push(concat([
          numberToHex(step.actionOpcode, { size: 1 }),
          step.target,
          numberToHex(callDataLen, { size: 2 }),
          step.callData,
        ]));
      }
    } else {
      stepParts.push(concat([
        numberToHex(step.actionOpcode, { size: 1 }),
        step.target,
        step.approvalToken,
        padHex(toHex(step.approvalAmount), { size: 16 }),
        numberToHex(callDataLen, { size: 2 }),
        step.callData,
      ]));
    }
  }

  const packedPlan = concat([
    header,
    ...inputParts,
    ...outputParts,
    ...stepParts,
    sig,
  ]);

  return { packedPlan, signature: sig };
}

export function encodeTapeRouterUnifiedExecute(params: UnifiedPlanParams): Hex {
  const { packedPlan, signature } = encodeTapeRouterUnifiedPlan(params);
  return encodeFunctionData({
    abi: parseAbi([
      'function executePlan(bytes packedPlan, bytes signature) external returns (uint256[] netUserOuts, uint256[] totalFees)',
    ]),
    functionName: 'executePlan',
    args: [packedPlan, signature],
  });
}

import { globalHookDataBuilder, type HookDataContext } from './hookDataBuilder.js';

const MIN_SQRT_RATIO_PLUS_1 = 4295128740n;
const MAX_SQRT_RATIO_MINUS_1 = 1461446703485210103287273052203988822378723970341n;

/**
 * Encodes a direct Uniswap v4 `PoolManager.unlock(abi.encode(V4FlashChain))` calldata payload
 * for `TapeRouterUnified` (`OPCODE_V4_UNLOCK` / `0xC2`), resolving `hookData` via `HookDataBuilder`.
 */
export function encodeV4PoolManagerUnlockSingle(params: {
  tokenIn: Address;
  tokenOut: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
  amountIn: bigint;
  recipient: Address;
  sender?: Address;
  hookData?: Hex;
}): Hex {
  const [currency0, currency1] =
    params.tokenIn.toLowerCase() < params.tokenOut.toLowerCase()
      ? [params.tokenIn, params.tokenOut]
      : [params.tokenOut, params.tokenIn];
  const zeroForOne = params.tokenIn.toLowerCase() === currency0.toLowerCase();
  const sqrtPriceLimitX96 = zeroForOne ? MIN_SQRT_RATIO_PLUS_1 : MAX_SQRT_RATIO_MINUS_1;

  const resolvedHookData =
    params.hookData ??
    globalHookDataBuilder.buildHookData({
      hookAddress: params.hooks,
      sender: params.sender ?? params.recipient,
      tokenIn: params.tokenIn,
      tokenOut: params.tokenOut,
      amountIn: params.amountIn,
    });

  const flashChain = encodeAbiParameters(
    [
      {
        type: 'tuple',
        components: [
          {
            name: 'poolKeys',
            type: 'tuple[]',
            components: [
              { name: 'currency0', type: 'address' },
              { name: 'currency1', type: 'address' },
              { name: 'fee', type: 'uint24' },
              { name: 'tickSpacing', type: 'int24' },
              { name: 'hooks', type: 'address' },
            ],
          },
          {
            name: 'swapParams',
            type: 'tuple[]',
            components: [
              { name: 'zeroForOne', type: 'bool' },
              { name: 'amountSpecified', type: 'int256' },
              { name: 'sqrtPriceLimitX96', type: 'uint160' },
            ],
          },
          { name: 'hookData', type: 'bytes[]' },
          { name: 'currencyIn', type: 'address' },
          { name: 'currencyOut', type: 'address' },
          { name: 'recipient', type: 'address' },
        ],
      },
    ],
    [
      {
        poolKeys: [
          {
            currency0,
            currency1,
            fee: params.fee,
            tickSpacing: params.tickSpacing,
            hooks: params.hooks,
          },
        ],
        swapParams: [
          {
            zeroForOne,
            amountSpecified: -params.amountIn,
            sqrtPriceLimitX96,
          },
        ],
        hookData: [resolvedHookData],
        currencyIn: params.tokenIn,
        currencyOut: params.tokenOut,
        recipient: params.recipient,
      },
    ]
  );

  return encodeFunctionData({
    abi: parseAbi(['function unlock(bytes data) external returns (bytes)']),
    functionName: 'unlock',
    args: [flashChain],
  });
}

/**
 * Encodes a v2.6 ultra-compact Uniswap v4 PoolManager step header (3 bytes instead of 59 bytes,
 * saving 56 bytes of L1/L2 calldata per v4 step via FLAG_COMPACT_STEP | FLAG_CANONICAL_PM).
 */
export function encodeCompactV4PoolManagerStep(unlockCallData: Hex): Hex {
  const FLAG_COMPACT_STEP = 0x80;
  const FLAG_CANONICAL_PM = 0x40;
  const OPCODE_V4_UNLOCK = 0x02;
  const compactByte = FLAG_COMPACT_STEP | FLAG_CANONICAL_PM | OPCODE_V4_UNLOCK;
  const dataBytesLen = (unlockCallData.length - 2) / 2;
  return concat([
    numberToHex(compactByte, { size: 1 }),
    numberToHex(dataBytesLen, { size: 2 }),
    unlockCallData,
  ]);
}

/**
 * Encodes hook-specific `hookData` via the pluggable HookDataBuilder registry.
 */
export function encodeV4HookData(ctx: HookDataContext): Hex {
  return globalHookDataBuilder.buildHookData(ctx);
}
