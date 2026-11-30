// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ITapeRouterUnified, IMsgSender, IPoolManager, IExttload, IWETH} from "./interfaces/ITapeRouterUnified.sol";

/**
 * @title TapeRouterUnified
 * @notice 100% Permissionless, Multi-Chain Decentralized Net-Delta Smart Order Router (Robinhood Chain 4663 / Base 8453 / Arbitrum 42161).
 *         Supports single-hop swaps, multi-pool splits, multi-hop triangles, multi-asset basket rebalancing,
 *         native ETH msg.value settlement/wrap/unwrap, bit-packed compact calldata steps, deterministic CREATE2
 *         Uniswap v3 verification, single-lock multi-hop Uniswap v4 flash chaining, and IMsgSender reflection.
 * @dev Bytecode strictly < 24,576 bytes (EIP-170). Zero proxy/diamond delegatecall overhead.
 */
contract TapeRouterUnified is Ownable2Step, EIP712, ITapeRouterUnified {
    using SafeERC20 for IERC20;

    // =========================================================================
    // CONSTANTS & IMMUTABLES
    // =========================================================================

    string public constant ROUTER_VERSION = "unified.v2_6.permissionless";
    uint256 public constant DRIFT_BPS_DENOMINATOR = 10_000;
    uint256 public constant PARTNER_FEE_BPS_DENOMINATOR = 100_000;
    uint256 public constant SURPLUS_SHARE_BPS_DENOMINATOR = 10_000;
    uint16  public constant MAX_PARTNER_FEE_BPS = 3000; // 300 bps (3.00%) in 1e5 precision
    uint16  public constant MAX_PARTNER_SURPLUS_SHARE_BPS = 5000; // 50% in 1e4 precision

    // Canonical Robinhood Chain Defaults (Chain ID 4663)
    address public constant CANONICAL_V3_FACTORY = 0x1f7d7550B1b028f7571E69A784071F0205FD2EfA;
    address public constant CANONICAL_POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address public constant CANONICAL_WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    bytes32 public constant POOL_INIT_CODE_HASH = 0xe34f199b19b2b4f47f68442619d555527d244f78a329773785e2184b5dd2169c;

    // Multi-Chain Immutable Addresses (Zero runtime SLOAD overhead across Robinhood / Base / Arbitrum)
    address public immutable V3_FACTORY;
    address public immutable POOL_MANAGER;
    address public immutable WETH;

    // Action Opcodes & Compact Calldata Bit-Flags
    uint8 public constant OPCODE_V3_DIRECT    = 0x01;
    uint8 public constant OPCODE_V4_UNLOCK    = 0x02;
    uint8 public constant OPCODE_UR_EXECUTE   = 0x03;
    uint8 public constant OPCODE_GENERIC_CALL = 0x04;
    uint8 public constant OPCODE_MASK         = 0x0f;
    uint8 public constant FLAG_COMPACT_STEP   = 0x80; // Omits approvalToken (20B) + approvalAmount (16B) -> saves 36B/step
    uint8 public constant FLAG_CANONICAL_PM   = 0x40; // With FLAG_COMPACT_STEP, omits target (20B) -> uses POOL_MANAGER (saves 56B/step)

    // EIP-712 Typehashes
    bytes32 public constant UNIFIED_PLAN_TYPEHASH = keccak256(
        "Plan(address sender,address partnerTreasury,uint16 partnerFeeBps,bytes32 inputsHash,bytes32 outputsHash,bytes32 instructionsHash,uint64 nonce,uint32 deadline)"
    );

    bytes32 public constant INPUT_LEG_TYPEHASH = keccak256(
        "InputLeg(address tokenIn,uint128 amountIn)"
    );

    bytes32 public constant OUTPUT_LEG_TYPEHASH = keccak256(
        "OutputLeg(address tokenOut,uint128 minBaselineOut,uint128 minUserOut,uint128 quotedUserOut)"
    );

    bytes32 public constant ROUTE_STEP_TYPEHASH = keccak256(
        "RouteStep(uint8 actionOpcode,address target,address approvalToken,uint128 approvalAmount,bytes32 callDataHash)"
    );

    // EIP-1153 Transient Storage Slots
    bytes32 private constant TRANSIENT_REENTRANCY_SLOT  = keccak256("tape.router.unified.v1.reentrancy");
    bytes32 private constant TRANSIENT_ACTIVE_POOL_SLOT = keccak256("tape.router.unified.v1.activePool");
    bytes32 private constant TRANSIENT_V4_MANAGER_SLOT  = keccak256("tape.router.unified.v1.v4Manager");
    bytes32 private constant TRANSIENT_SENDER_SLOT      = keccak256("tape.router.unified.v1.msgSender");

    // =========================================================================
    // STATE VARIABLES
    // =========================================================================

    address public protocolTreasury;
    mapping(address => bool) public isQuoteSigner;
    bool public unsignedFallbackEnabled;
    uint256 public executionDriftShareBps = 10_000; // 100% of drift captured (default 100% protocol)

    mapping(address => uint16) public partnerSurplusShareBps;
    mapping(address => bool) public approvedPartners;
    mapping(address => bool) public approvedTargets;
    mapping(address => mapping(bytes4 => bool)) public approvedSelectors;
    mapping(address => mapping(uint64 => bool)) public usedNonces;
    mapping(address => uint256) public minDriftThreshold;

    // =========================================================================
    // MODIFIERS
    // =========================================================================

    modifier nonReentrantUnified() {
        bytes32 slot = TRANSIENT_REENTRANCY_SLOT;
        assembly ("memory-safe") {
            if tload(slot) {
                mstore(0x00, 0xab143c06) // ReentrancyGuardReentrantCall()
                revert(0x1c, 0x04)
            }
            tstore(slot, 1)
        }
        _;
        assembly ("memory-safe") {
            tstore(slot, 0)
        }
    }

    // =========================================================================
    // CONSTRUCTOR & NATIVE ETH RECEIVE
    // =========================================================================

    constructor(
        address initialOwner,
        address initialProtocolTreasury,
        address initialQuoteSigner,
        address v3Factory,
        address poolManager,
        address weth,
        address[] memory initialTargets,
        bytes4[][] memory initialSelectors
    )
        Ownable(initialOwner)
        EIP712("TapeRouterUnified", "1")
    {
        if (initialProtocolTreasury == address(0)) revert ZeroAddress();
        if (initialQuoteSigner == address(0)) revert ZeroAddress();
        if (initialTargets.length != initialSelectors.length) revert ArrayLengthMismatch();

        V3_FACTORY = v3Factory != address(0) ? v3Factory : CANONICAL_V3_FACTORY;
        POOL_MANAGER = poolManager != address(0) ? poolManager : CANONICAL_POOL_MANAGER;
        WETH = weth != address(0) ? weth : CANONICAL_WETH;

        protocolTreasury = initialProtocolTreasury;
        isQuoteSigner[initialQuoteSigner] = true;

        emit ProtocolTreasuryUpdated(address(0), initialProtocolTreasury);
        emit QuoteSignerUpdated(initialQuoteSigner, true);

        // Pre-activate canonical targets for backward compatibility and fast introspection
        uint256 targetsLen = initialTargets.length;
        for (uint256 i = 0; i < targetsLen; ) {
            address target = initialTargets[i];
            if (target != address(0)) {
                approvedTargets[target] = true;
                emit TargetActivated(target);

                bytes4[] memory selectors = initialSelectors[i];
                uint256 sLen = selectors.length;
                for (uint256 j = 0; j < sLen; ) {
                    bytes4 sel = selectors[j];
                    if (sel != bytes4(0) && !_isPermanentlyForbiddenSelector(sel)) {
                        approvedSelectors[target][sel] = true;
                        emit TargetSelectorActivated(target, sel);
                    }
                    unchecked { ++j; }
                }
            }
            unchecked { ++i; }
        }
    }

    /// @notice Accepts native ETH from WETH.withdraw() and Uniswap v4 PoolManager.take(address(0), ...)
    receive() external payable {}

    // =========================================================================
    // IMsgSender HOOK COMPATIBILITY
    // =========================================================================

    /**
     * @notice Implements IMsgSender so user-aware Uniswap v4 hooks can inspect the true end-user
     *         swapper address executing through TapeRouterUnified.
     */
    function msgSender() external view override returns (address swapper) {
        bytes32 slot = TRANSIENT_SENDER_SLOT;
        assembly ("memory-safe") {
            swapper := tload(slot)
        }
        if (swapper == address(0)) {
            swapper = msg.sender;
        }
    }

    // =========================================================================
    // CORE UNIFIED EXECUTION ENGINE
    // =========================================================================

    /**
     * @notice Executes a packed net-delta execution plan covering any swap, split, triangle, or basket rebalance.
     * @param packedPlan Tightly packed instruction byte stream (Fixed header + inputs + outputs + route steps + sig)
     * @param signature Off-chain EIP-712 attestation from authorized quoteSigner
     * @return netUserOuts Array of net output amounts delivered to sender for each output leg
     * @return totalFees Array of total protocol + partner fees captured for each output leg
     */
    function executePlan(
        bytes calldata packedPlan,
        bytes calldata signature
    ) external payable nonReentrantUnified returns (uint256[] memory netUserOuts, uint256[] memory totalFees) {
        // Minimum payload: Header (57B) + 1 Input (36B) + 1 Output (68B) + 1 Compact Step (3B) = 164 bytes (+ sigLen)
        uint256 sigLen = signature.length;
        if (packedPlan.length < 164 + sigLen) revert MalformedCalldataLength(164 + sigLen, packedPlan.length);

        // 1. Unpack Header directly from calldata
        address sender          = address(bytes20(packedPlan[0:20]));
        if (msg.sender != sender) revert UnauthorizedSender();

        address partnerTreasury = address(bytes20(packedPlan[20:40]));
        uint16  partnerFeeBps   = uint16(bytes2(packedPlan[40:42]));
        uint64  nonce           = uint64(bytes8(packedPlan[42:50]));
        uint32  deadline        = uint32(bytes4(packedPlan[50:54]));
        uint8   inputCount      = uint8(packedPlan[54]);
        uint8   outputCount     = uint8(packedPlan[55]);
        uint8   stepCount       = uint8(packedPlan[56]);

        if (inputCount == 0 || outputCount == 0 || stepCount == 0) revert EmptyPlan();
        if (partnerFeeBps > MAX_PARTNER_FEE_BPS) revert PartnerFeeExceedsCap(partnerFeeBps, MAX_PARTNER_FEE_BPS);
        if (partnerFeeBps > 0 && partnerTreasury == address(0)) revert ZeroAddress();
        if (block.timestamp > deadline) revert ExpiredDeadline();
        if (usedNonces[sender][nonce]) revert NonceAlreadyUsed(sender, nonce);
        usedNonces[sender][nonce] = true;

        // Snapshot pre-call native ETH & WETH balances before any wrap/swap
        uint256 preEthBal = address(this).balance - msg.value;
        uint256 preWethBal = WETH.code.length > 0 ? IERC20(WETH).balanceOf(address(this)) : 0;

        // Set transient sender for IMsgSender hook compatibility
        bytes32 senderSlot = TRANSIENT_SENDER_SLOT;
        assembly ("memory-safe") {
            tstore(senderSlot, sender)
        }

        // 2. Zero-Memory EIP-712 Hashing & Calldata Length Reconciliation
        _verifyPlanSignature(
            packedPlan,
            signature,
            sender,
            partnerTreasury,
            partnerFeeBps,
            nonce,
            deadline,
            inputCount,
            outputCount,
            stepCount
        );

        // 3. Pull Input Tokens from Sender (native ETH msg.value, auto-WETH wrap, or ERC-20 safeTransferFrom)
        uint256 inOffset = 57;
        uint256 nativeConsumed = 0;
        for (uint8 i = 0; i < inputCount; ) {
            address tokenIn = address(bytes20(packedPlan[inOffset:inOffset + 20]));
            uint128 amountIn = uint128(bytes16(packedPlan[inOffset + 20:inOffset + 36]));
            if (amountIn == 0) revert ZeroAmount();

            if (tokenIn == address(0)) {
                // Direct native ETH input (for v4 native currency pools or downstream wrap)
                uint256 needed = nativeConsumed + uint256(amountIn);
                if (msg.value < needed) revert InsufficientMsgValue(needed, msg.value);
                nativeConsumed = needed;
            } else if (tokenIn == WETH && msg.value >= nativeConsumed + uint256(amountIn)) {
                // Automatic native ETH -> WETH wrap (-22k gas vs separate pre-wrap tx)
                nativeConsumed += uint256(amountIn);
                IWETH(WETH).deposit{value: uint256(amountIn)}();
            } else {
                uint256 balBefore = IERC20(tokenIn).balanceOf(address(this));
                IERC20(tokenIn).safeTransferFrom(sender, address(this), amountIn);
                uint256 actualAmountIn = IERC20(tokenIn).balanceOf(address(this)) - balBefore;
                if (actualAmountIn == 0) revert ZeroAmount();
            }

            inOffset += 36;
            unchecked { ++i; }
        }

        // Atomically refund any excess msg.value before output balance accounting
        if (msg.value > nativeConsumed) {
            _safeTransferETH(sender, msg.value - nativeConsumed);
        }

        // 4. Record Pre-Execution Output Balances
        uint256 outOffset = inOffset;
        uint256[] memory balanceBefore = new uint256[](outputCount);
        for (uint8 j = 0; j < outputCount; ) {
            address tokenOut = address(bytes20(packedPlan[outOffset:outOffset + 20]));
            if (tokenOut == address(0)) {
                balanceBefore[j] = preEthBal;
            } else {
                balanceBefore[j] = IERC20(tokenOut).balanceOf(address(this));
            }
            outOffset += 68;
            unchecked { ++j; }
        }

        // 5. Execute Route Instructions Permissionlessly (supporting standard 59B and compact 3B/23B steps)
        uint256 stepOffset = outOffset;
        for (uint8 k = 0; k < stepCount; ) {
            (
                uint8 actionOpcode,
                address target,
                address approvalToken,
                uint128 approvalAmount,
                bytes calldata callData,
                uint256 nextOffset
            ) = _decodeStep(packedPlan, stepOffset);

            _executeStep(
                actionOpcode,
                target,
                approvalToken,
                approvalAmount,
                callData,
                packedPlan,
                inputCount,
                outputCount
            );

            stepOffset = nextOffset;
            unchecked { ++k; }
        }

        // 6. Settle Outputs, Enforce User Slippage, Auto-Unwrap WETH if Native ETH Requested, and Capture Positive Drift
        outOffset = 57 + (uint256(inputCount) * 36);

        uint256 aggProtocolFee;
        uint256 aggPartnerFee;
        (netUserOuts, totalFees, aggProtocolFee, aggPartnerFee) = _settleOutputs(
            packedPlan,
            sender,
            partnerTreasury,
            partnerFeeBps,
            outOffset,
            outputCount,
            balanceBefore,
            preWethBal
        );

        // Clear transient sender
        assembly ("memory-safe") {
            tstore(senderSlot, 0)
        }

        emit TapePlanExecuted(
            sender,
            partnerTreasury,
            inputCount,
            outputCount,
            aggProtocolFee,
            aggPartnerFee
        );
    }

    function _decodeStep(
        bytes calldata packedPlan,
        uint256 cursor
    ) internal view returns (
        uint8 rawOpcode,
        address target,
        address approvalToken,
        uint128 approvalAmount,
        bytes calldata callData,
        uint256 nextCursor
    ) {
        rawOpcode = uint8(packedPlan[cursor]);
        if ((rawOpcode & FLAG_COMPACT_STEP) != 0) {
            if ((rawOpcode & FLAG_CANONICAL_PM) != 0) {
                // Ultra-compact v4 PoolManager step: 1B opcode + 2B len = 3B header (saves 56B calldata!)
                target = POOL_MANAGER;
                uint16 callDataLen = uint16(bytes2(packedPlan[cursor + 1:cursor + 3]));
                callData = packedPlan[cursor + 3:cursor + 3 + callDataLen];
                nextCursor = cursor + 3 + callDataLen;
            } else {
                // Compact step (no ERC-20 approval): 1B opcode + 20B target + 2B len = 23B header (saves 36B calldata!)
                target = address(bytes20(packedPlan[cursor + 1:cursor + 21]));
                uint16 callDataLen = uint16(bytes2(packedPlan[cursor + 21:cursor + 23]));
                callData = packedPlan[cursor + 23:cursor + 23 + callDataLen];
                nextCursor = cursor + 23 + callDataLen;
            }
            approvalToken = address(0);
            approvalAmount = 0;
        } else {
            // Legacy 59B full step header (100% backward compatible)
            target = address(bytes20(packedPlan[cursor + 1:cursor + 21]));
            approvalToken = address(bytes20(packedPlan[cursor + 21:cursor + 41]));
            approvalAmount = uint128(bytes16(packedPlan[cursor + 41:cursor + 57]));
            uint16 callDataLen = uint16(bytes2(packedPlan[cursor + 57:cursor + 59]));
            callData = packedPlan[cursor + 59:cursor + 59 + callDataLen];
            nextCursor = cursor + 59 + callDataLen;
        }
    }

    function _settleOutputs(
        bytes calldata packedPlan,
        address sender,
        address partnerTreasury,
        uint16 partnerFeeBps,
        uint256 outOffset,
        uint8 outputCount,
        uint256[] memory balanceBefore,
        uint256 preWethBal
    ) internal returns (
        uint256[] memory netUserOuts,
        uint256[] memory totalFees,
        uint256 aggProtocolFee,
        uint256 aggPartnerFee
    ) {
        netUserOuts = new uint256[](outputCount);
        totalFees = new uint256[](outputCount);
        uint16 surplusShareBps = (partnerTreasury != address(0)) ? partnerSurplusShareBps[partnerTreasury] : 0;

        for (uint8 j = 0; j < outputCount; ) {
            address tokenOut      = address(bytes20(packedPlan[outOffset:outOffset + 20]));
            uint128 minUserOut    = uint128(bytes16(packedPlan[outOffset + 36:outOffset + 52]));
            uint128 quotedUserOut = uint128(bytes16(packedPlan[outOffset + 52:outOffset + 68]));

            uint256 legProtoFee;
            uint256 legPartnerFee;
            (netUserOuts[j], legProtoFee, legPartnerFee) = _settleSingleOutput(
                tokenOut,
                minUserOut,
                quotedUserOut,
                balanceBefore[j],
                preWethBal,
                sender,
                partnerTreasury,
                partnerFeeBps,
                surplusShareBps
            );

            totalFees[j] = legProtoFee + legPartnerFee;
            aggProtocolFee += legProtoFee;
            aggPartnerFee += legPartnerFee;

            outOffset += 68;
            unchecked { ++j; }
        }
    }

    function _settleSingleOutput(
        address tokenOut,
        uint128 minUserOut,
        uint128 quotedUserOut,
        uint256 balBefore,
        uint256 preWethBal,
        address sender,
        address partnerTreasury,
        uint16 partnerFeeBps,
        uint16 surplusShareBps
    ) internal returns (
        uint256 netUserOut,
        uint256 protoFee,
        uint256 partnerFee
    ) {
        uint256 actualOut;
        if (tokenOut == address(0)) {
            // Native ETH output: if swap produced WETH, auto-unwrap WETH -> native ETH
            if (WETH.code.length > 0) {
                uint256 curWethBal = IERC20(WETH).balanceOf(address(this));
                if (curWethBal > preWethBal) {
                    IWETH(WETH).withdraw(curWethBal - preWethBal);
                }
            }
            uint256 ethAfter = address(this).balance;
            actualOut = ethAfter > balBefore ? ethAfter - balBefore : 0;
        } else {
            uint256 balanceAfter = IERC20(tokenOut).balanceOf(address(this));
            actualOut = balanceAfter > balBefore ? balanceAfter - balBefore : 0;
        }

        // Security Invariant: Strict minUserOut revert floor
        if (actualOut < minUserOut) {
            revert InsufficientUserOutput(tokenOut, actualOut, minUserOut);
        }

        // 1. Explicit Partner Fee Pass-Through (permissionless)
        uint256 explicitPartnerFee = 0;
        if (partnerTreasury != address(0) && partnerFeeBps > 0) {
            explicitPartnerFee = (actualOut * partnerFeeBps) / PARTNER_FEE_BPS_DENOMINATOR;
        }

        // 2. Positive Drift Calculation & Surplus Split
        if (actualOut <= quotedUserOut) {
            netUserOut = actualOut - explicitPartnerFee;
        } else {
            uint256 positiveDrift = actualOut - quotedUserOut;
            uint256 rawDriftFee = (positiveDrift * executionDriftShareBps) / DRIFT_BPS_DENOMINATOR;

            if (rawDriftFee <= getMinDriftThreshold(tokenOut)) {
                netUserOut = actualOut - explicitPartnerFee;
            } else {
                netUserOut = (actualOut - rawDriftFee) - explicitPartnerFee;

                if (partnerTreasury != address(0) && surplusShareBps > 0) {
                    partnerFee = (rawDriftFee * surplusShareBps) / SURPLUS_SHARE_BPS_DENOMINATOR;
                    protoFee = rawDriftFee - partnerFee;
                } else {
                    protoFee = rawDriftFee;
                }

                if (protoFee > 0) {
                    _transferAsset(tokenOut, protocolTreasury, protoFee);
                }

                emit TapeExecutionDriftCaptured(
                    sender,
                    tokenOut,
                    quotedUserOut,
                    actualOut,
                    protoFee,
                    partnerFee
                );
            }
        }

        if (explicitPartnerFee > 0) {
            partnerFee += explicitPartnerFee;
        }
        if (partnerFee > 0) {
            _transferAsset(tokenOut, partnerTreasury, partnerFee);
        }

        _transferAsset(tokenOut, sender, netUserOut);
    }

    function _transferAsset(address token, address to, uint256 amount) internal {
        if (amount == 0) return;
        if (token == address(0)) {
            _safeTransferETH(to, amount);
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
    }

    function _safeTransferETH(address to, uint256 amount) internal {
        (bool ok, ) = to.call{value: amount}("");
        if (!ok) revert ETHTransferFailed();
    }

    // =========================================================================
    // ZERO-MEMORY EIP-712 VERIFICATION & CALLDATA BOUNDS RECONCILIATION
    // =========================================================================

    function _verifyPlanSignature(
        bytes calldata packedPlan,
        bytes calldata signature,
        address sender,
        address partnerTreasury,
        uint16 partnerFeeBps,
        uint64 nonce,
        uint32 deadline,
        uint8 inputCount,
        uint8 outputCount,
        uint8 stepCount
    ) internal view {
        bytes32[] memory inputHashes = new bytes32[](inputCount);
        uint256 cursor = 57;
        for (uint8 i = 0; i < inputCount; ) {
            address tokenIn = address(bytes20(packedPlan[cursor:cursor + 20]));
            uint128 amountIn = uint128(bytes16(packedPlan[cursor + 20:cursor + 36]));
            inputHashes[i] = keccak256(abi.encode(INPUT_LEG_TYPEHASH, tokenIn, uint256(amountIn)));
            cursor += 36;
            unchecked { ++i; }
        }
        bytes32 inputsHash = keccak256(abi.encodePacked(inputHashes));

        bytes32[] memory outputHashes = new bytes32[](outputCount);
        for (uint8 j = 0; j < outputCount; ) {
            address tokenOut      = address(bytes20(packedPlan[cursor:cursor + 20]));
            uint128 minBase       = uint128(bytes16(packedPlan[cursor + 20:cursor + 36]));
            uint128 minUser       = uint128(bytes16(packedPlan[cursor + 36:cursor + 52]));
            uint128 quotedUser    = uint128(bytes16(packedPlan[cursor + 52:cursor + 68]));
            outputHashes[j] = keccak256(abi.encode(OUTPUT_LEG_TYPEHASH, tokenOut, uint256(minBase), uint256(minUser), uint256(quotedUser)));
            cursor += 68;
            unchecked { ++j; }
        }
        bytes32 outputsHash = keccak256(abi.encodePacked(outputHashes));

        uint256 sigLen = signature.length;
        uint256 bodyEnd = packedPlan.length - sigLen;
        bytes32[] memory stepHashes = new bytes32[](stepCount);
        for (uint8 k = 0; k < stepCount; ) {
            if (cursor + 3 > bodyEnd) {
                revert MalformedCalldataLength(bodyEnd, cursor + 3);
            }
            (
                uint8 actionOpcode,
                address target,
                address approvalToken,
                uint128 approvalAmount,
                bytes calldata callDataSlice,
                uint256 nextCursor
            ) = _decodeStep(packedPlan, cursor);

            if (nextCursor > bodyEnd) {
                revert MalformedCalldataLength(bodyEnd, nextCursor);
            }

            stepHashes[k] = keccak256(
                abi.encode(
                    ROUTE_STEP_TYPEHASH,
                    uint256(actionOpcode),
                    target,
                    approvalToken,
                    uint256(approvalAmount),
                    keccak256(callDataSlice)
                )
            );
            cursor = nextCursor;
            unchecked { ++k; }
        }
        bytes32 instructionsHash = keccak256(abi.encodePacked(stepHashes));

        if (cursor != bodyEnd) {
            revert MalformedCalldataLength(bodyEnd, cursor);
        }

        bytes32 structHash = keccak256(
            abi.encode(
                UNIFIED_PLAN_TYPEHASH,
                sender,
                partnerTreasury,
                uint256(partnerFeeBps),
                inputsHash,
                outputsHash,
                instructionsHash,
                uint256(nonce),
                uint256(deadline)
            )
        );

        if (unsignedFallbackEnabled && sigLen == 0) {
            return;
        }

        bytes32 digest = _hashTypedDataV4(structHash);
        (address recovered, ECDSA.RecoverError err, ) = ECDSA.tryRecover(digest, signature);
        if (err != ECDSA.RecoverError.NoError || !isQuoteSigner[recovered]) {
            revert InvalidQuoteSignature();
        }
    }

    // =========================================================================
    // INSTRUCTION STEP EXECUTION (100% PERMISSIONLESS)
    // =========================================================================

    function _executeStep(
        uint8 actionOpcode,
        address target,
        address approvalToken,
        uint128 approvalAmount,
        bytes calldata callData,
        bytes calldata packedPlan,
        uint8 inputCount,
        uint8 outputCount
    ) internal {
        if (target == address(0)) revert ZeroAddress();
        if (target == address(this)) revert ForbiddenTarget(target);
        uint8 baseOpcode = actionOpcode & OPCODE_MASK;
        if (baseOpcode == OPCODE_GENERIC_CALL) {
            _validateGenericTarget(target, packedPlan, inputCount, outputCount);
        }
        if (callData.length < 4) revert MalformedCalldataLength(4, callData.length);

        bytes4 selector = bytes4(callData[:4]);
        if (_isPermanentlyForbiddenSelector(selector)) revert ForbiddenSelector(selector);

        // Pre-call ERC-20 approval grant
        if (approvalToken != address(0) && approvalAmount > 0) {
            uint256 curBal = IERC20(approvalToken).balanceOf(address(this));
            uint256 safeApproval = approvalAmount > curBal ? curBal : uint256(approvalAmount);
            if (safeApproval > 0) {
                IERC20(approvalToken).forceApprove(target, safeApproval);
            }
        }

        bytes32 transientSlot = bytes32(0);
        if (baseOpcode == OPCODE_V3_DIRECT) {
            transientSlot = TRANSIENT_ACTIVE_POOL_SLOT;
        } else if (baseOpcode == OPCODE_V4_UNLOCK) {
            transientSlot = TRANSIENT_V4_MANAGER_SLOT;
        }

        if (transientSlot != bytes32(0)) {
            assembly ("memory-safe") {
                tstore(transientSlot, target)
            }
        }

        (bool success, bytes memory result) = target.call(callData);

        if (transientSlot != bytes32(0)) {
            assembly ("memory-safe") {
                tstore(transientSlot, 0)
            }
        }

        // Post-call security reset: forceApprove(target, 0) to ensure zero lingering allowance
        if (approvalToken != address(0) && approvalAmount > 0) {
            IERC20(approvalToken).forceApprove(target, 0);
        }

        if (!success) _revertWithReason(result);
    }

    /**
     * @notice Ensures OPCODE_GENERIC_CALL cannot target any input.tokenIn or output.tokenOut
     *         referenced in the execution plan, preventing arbitrary ERC-20 calls outside the selector blocklist.
     */
    function _validateGenericTarget(
        address target,
        bytes calldata packedPlan,
        uint8 inputCount,
        uint8 outputCount
    ) internal pure {
        uint256 offset = 57;
        for (uint8 i = 0; i < inputCount; ) {
            if (target == address(bytes20(packedPlan[offset:offset + 20]))) {
                revert ForbiddenTarget(target);
            }
            offset += 36;
            unchecked { ++i; }
        }
        for (uint8 j = 0; j < outputCount; ) {
            if (target == address(bytes20(packedPlan[offset:offset + 20]))) {
                revert ForbiddenTarget(target);
            }
            offset += 68;
            unchecked { ++j; }
        }
    }

    // =========================================================================
    // CALLBACK HOOKS (Deterministic CREATE2 Uniswap v3 & Singleton Uniswap v4)
    // =========================================================================

    /**
     * @notice Computes deterministic Uniswap v3 Pool address using CREATE2
     */
    function computeV3PoolAddress(
        address factory,
        address tokenA,
        address tokenB,
        uint24 fee
    ) public pure returns (address pool) {
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        bytes32 salt = keccak256(abi.encode(token0, token1, fee));
        pool = address(
            uint160(
                uint256(
                    keccak256(
                        abi.encodePacked(
                            hex"ff",
                            factory,
                            salt,
                            POOL_INIT_CODE_HASH
                        )
                    )
                )
            )
        );
    }

    /**
     * @notice 100% Permissionless Uniswap v3 Direct Flash Callback.
     *         Validates caller deterministically via CREATE2 against immutable V3_FACTORY
     *         (multi-chain: Robinhood / Base / Arbitrum) or transient storage slot.
     */
    function uniswapV3SwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external {
        if (data.length >= 76) {
            (address token0, address token1, uint24 fee) = abi.decode(data, (address, address, uint24));
            address expectedPoolChain = computeV3PoolAddress(V3_FACTORY, token0, token1, fee);
            address expectedPoolStandard = computeV3PoolAddress(0x1F98431c8aD98523631AE4a59f267346ea31F984, token0, token1, fee);

            if (msg.sender != expectedPoolChain && msg.sender != expectedPoolStandard) {
                bytes32 slot = TRANSIENT_ACTIVE_POOL_SLOT;
                bytes32 activePool;
                assembly ("memory-safe") {
                    activePool := tload(slot)
                }
                if (msg.sender != address(uint160(uint256(activePool)))) {
                    revert UnauthorizedCallback(msg.sender);
                }
            }

            if (amount0Delta > 0) {
                IERC20(token0).safeTransfer(msg.sender, uint256(amount0Delta));
            }
            if (amount1Delta > 0) {
                IERC20(token1).safeTransfer(msg.sender, uint256(amount1Delta));
            }
        } else {
            bytes32 slot = TRANSIENT_ACTIVE_POOL_SLOT;
            bytes32 activePool;
            assembly ("memory-safe") {
                activePool := tload(slot)
            }
            if (msg.sender != address(uint160(uint256(activePool)))) {
                revert UnauthorizedCallback(msg.sender);
            }
        }
    }

    /**
     * @notice Helper to safely decode V4FlashChain payload
     */
    function decodeV4FlashChain(bytes calldata data) external pure returns (V4FlashChain memory) {
        return abi.decode(data, (V4FlashChain));
    }

    /**
     * @notice Permissionless Singleton Uniswap v4 PoolManager.unlock callback with single-lock
     *         multi-hop flash chaining and native ETH (address(0)) settlement.
     */
    function unlockCallback(
        bytes calldata data
    ) external returns (bytes memory) {
        bytes32 expectedManager;
        bytes32 slot = TRANSIENT_V4_MANAGER_SLOT;
        assembly ("memory-safe") {
            expectedManager := tload(slot)
        }
        address manager = address(uint160(uint256(expectedManager)));
        if (manager == address(0)) {
            manager = POOL_MANAGER;
        }
        if (msg.sender != manager && msg.sender != POOL_MANAGER) {
            revert UnauthorizedCallback(msg.sender);
        }

        // Single-Lock Multi-Hop Flash Chaining Execution
        if (data.length >= 64) {
            try this.decodeV4FlashChain(data) returns (V4FlashChain memory chain) {
                uint256 hopsLen = chain.poolKeys.length;
                if (hopsLen > 0) {
                    for (uint256 h = 0; h < hopsLen; ) {
                        IPoolManager.PoolKey memory key = IPoolManager.PoolKey({
                            currency0: chain.poolKeys[h].currency0,
                            currency1: chain.poolKeys[h].currency1,
                            fee: chain.poolKeys[h].fee,
                            tickSpacing: chain.poolKeys[h].tickSpacing,
                            hooks: chain.poolKeys[h].hooks
                        });

                        int256 specified = chain.swapParams[h].amountSpecified;
                        // Chained intermediate leg: dynamically feed output from previous hop
                        if (h > 0 && specified == 0) {
                            address hopIn = chain.swapParams[h].zeroForOne ? key.currency0 : key.currency1;
                            int256 currentDelta = _getV4CurrencyDelta(msg.sender, hopIn);
                            if (currentDelta > 0) {
                                specified = -currentDelta; // exact input of all available credit
                            }
                        }

                        IPoolManager.SwapParams memory params = IPoolManager.SwapParams({
                            zeroForOne: chain.swapParams[h].zeroForOne,
                            amountSpecified: specified,
                            sqrtPriceLimitX96: chain.swapParams[h].sqrtPriceLimitX96
                        });

                        bytes memory hData = h < chain.hookData.length ? chain.hookData[h] : bytes("");
                        IPoolManager(msg.sender).swap(key, params, hData);

                        unchecked { ++h; }
                    }

                    // Settle currencyIn negative delta (supports native ETH address(0) & ERC-20)
                    int256 inDelta = _getV4CurrencyDelta(msg.sender, chain.currencyIn);
                    if (inDelta < 0) {
                        uint256 toPay = uint256(-inDelta);
                        if (chain.currencyIn == address(0)) {
                            IPoolManager(msg.sender).settle{value: toPay}();
                        } else {
                            IPoolManager(msg.sender).sync(chain.currencyIn);
                            IERC20(chain.currencyIn).safeTransfer(msg.sender, toPay);
                            IPoolManager(msg.sender).settle();
                        }
                    }

                    // Take currencyOut positive delta (supports native ETH address(0) & ERC-20)
                    int256 outDelta = _getV4CurrencyDelta(msg.sender, chain.currencyOut);
                    address targetRecipient = chain.recipient != address(0) ? chain.recipient : address(this);
                    if (outDelta > 0) {
                        IPoolManager(msg.sender).take(chain.currencyOut, targetRecipient, uint256(outDelta));
                    }

                    // Clear residual positive dust (<= 10 wei) on all touched currencies to prevent CurrencyNotSettled
                    _clearResidualV4Dust(msg.sender, chain.currencyIn);
                    _clearResidualV4Dust(msg.sender, chain.currencyOut);
                    for (uint256 k = 0; k < hopsLen; ) {
                        _clearResidualV4Dust(msg.sender, chain.poolKeys[k].currency0);
                        _clearResidualV4Dust(msg.sender, chain.poolKeys[k].currency1);
                        unchecked { ++k; }
                    }

                    return data;
                }
            } catch {
                // If decoding fails, return raw data
            }
        }

        return data;
    }

    /**
     * @notice Reads Uniswap v4 currency delta via canonical TransientStateLibrary exttload(keccak256(target, currency)),
     *         with fallback to legacy currencyDelta() for mock PoolManagers.
     */
    function _getV4CurrencyDelta(address poolManager, address currency) internal view returns (int256 delta) {
        bytes32 slot;
        address self = address(this);
        assembly ("memory-safe") {
            mstore(0x00, and(self, 0xffffffffffffffffffffffffffffffffffffffff))
            mstore(0x20, and(currency, 0xffffffffffffffffffffffffffffffffffffffff))
            slot := keccak256(0x00, 0x40)
        }
        try IExttload(poolManager).exttload(slot) returns (bytes32 raw) {
            delta = int256(uint256(raw));
        } catch {
            delta = IPoolManager(poolManager).currencyDelta(self, currency);
        }
    }

    function _clearResidualV4Dust(address poolManager, address currency) internal {
        int256 delta = _getV4CurrencyDelta(poolManager, currency);
        if (delta > 0 && delta <= 10) {
            IPoolManager(poolManager).clear(currency, uint256(delta));
        } else if (delta > 10) {
            IPoolManager(poolManager).take(currency, address(this), uint256(delta));
        }
    }

    // =========================================================================
    // DUST THRESHOLD & DECIMALS SCALING
    // =========================================================================

    /**
     * @notice Cleanly scales dust thresholds: 10,000 units for 6-dec tokens (USDG = $0.01),
     *         custom per-token overrides via setMinDriftThreshold, and native ETH inherits WETH floor.
     */
    function getMinDriftThreshold(address token) public view returns (uint256) {
        uint256 custom = minDriftThreshold[token];
        if (custom != 0) return custom;

        if (token == address(0)) {
            uint256 wethCustom = minDriftThreshold[WETH];
            if (wethCustom != 0) return wethCustom;
            return 3_174_603_174_603; // ~$0.01 @ $3,150/ETH default for native ETH
        }

        // Fallback scaling based on ERC20 decimals
        try IERC20Metadata(token).decimals() returns (uint8 dec) {
            if (dec <= 6) {
                return 10_000; // 0.01 USDG
            } else if (dec <= 18) {
                return 10_000 * (10 ** (dec - 6)); // 1e16 units for 18-dec
            }
        } catch {}
        return 10_000;
    }

    // =========================================================================
    // ADMIN FUNCTIONS
    // =========================================================================

    function DOMAIN_SEPARATOR() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function setTarget(address target, bool active) external onlyOwner {
        if (target == address(0) || target == address(this)) revert ZeroAddress();
        approvedTargets[target] = active;
        if (active) emit TargetActivated(target);
    }

    function setTargetSelector(address target, bytes4 selector, bool allowed) external onlyOwner {
        if (target == address(0)) revert ZeroAddress();
        if (selector == bytes4(0)) revert ZeroSelector();
        if (_isPermanentlyForbiddenSelector(selector)) revert ForbiddenSelector(selector);

        approvedSelectors[target][selector] = allowed;
        if (allowed) {
            emit TargetSelectorActivated(target, selector);
        } else {
            emit TargetSelectorRevoked(target, selector);
        }
    }

    function setProtocolTreasury(address newTreasury) external onlyOwner {
        if (newTreasury == address(0)) revert ZeroAddress();
        emit ProtocolTreasuryUpdated(protocolTreasury, newTreasury);
        protocolTreasury = newTreasury;
    }

    function setQuoteSigner(address signer, bool authorized) external onlyOwner {
        if (signer == address(0)) revert ZeroAddress();
        isQuoteSigner[signer] = authorized;
        emit QuoteSignerUpdated(signer, authorized);
    }

    function setUnsignedFallback(bool enabled) external onlyOwner {
        unsignedFallbackEnabled = enabled;
        emit UnsignedFallbackUpdated(enabled);
    }

    function setApprovedPartner(address partner, bool isApproved) external onlyOwner {
        if (partner == address(0)) revert ZeroAddress();
        approvedPartners[partner] = isApproved;
        emit PartnerStatusUpdated(partner, isApproved);
    }

    function setPartnerSurplusShare(address partner, uint16 shareBps) external onlyOwner {
        if (partner == address(0)) revert ZeroAddress();
        if (shareBps > MAX_PARTNER_SURPLUS_SHARE_BPS) revert InvalidPartnerSurplusShareBps(shareBps);
        partnerSurplusShareBps[partner] = shareBps;
        emit PartnerSurplusShareUpdated(partner, shareBps);
    }

    function setExecutionDriftConfig(uint256 newShareBps) external onlyOwner {
        if (newShareBps > DRIFT_BPS_DENOMINATOR) revert InvalidDriftShareBps(newShareBps);
        executionDriftShareBps = newShareBps;
        emit DriftConfigUpdated(newShareBps);
    }

    function setMinDriftThreshold(address token, uint256 threshold) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        minDriftThreshold[token] = threshold;
        emit MinDriftThresholdUpdated(token, threshold);
    }

    // =========================================================================
    // INTERNAL HELPERS & FORBIDDEN SELECTORS BLOCKLIST
    // =========================================================================

    function _isPermanentlyForbiddenSelector(bytes4 sel) internal pure returns (bool) {
        return (
            sel == 0xa9059cbb || // transfer(address,uint256)
            sel == 0x23b872dd || // transferFrom(address,address,uint256)
            sel == 0xd505accf || // permit(address,address,uint256,uint256,uint8,bytes32,bytes32)
            sel == 0x095ea7b3 || // approve(address,uint256)
            sel == 0x39509351 || // increaseAllowance(address,uint256)
            sel == 0x30f28b7a || // permitTransferFrom (Permit2 single)
            sel == 0x36c78516 || // transferFrom (Permit2 single)
            sel == 0x0a3b0a4f || // permitTransferFrom (Permit2 batch)
            sel == 0x98da704a || // transferFrom (Permit2 batch)
            sel == 0xa22cb465 || // setApprovalForAll(address,bool)
            sel == 0x42842e0e || // safeTransferFrom(address,address,uint256)
            sel == 0xb88d4fde    // safeTransferFrom(address,address,uint256,bytes)
        );
    }

    function _revertWithReason(bytes memory result) internal pure {
        if (result.length > 0) {
            assembly ("memory-safe") {
                revert(add(32, result), mload(result))
            }
        }
        revert ExecutionFailed(result);
    }
}
