// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @notice Canonical UniswapX V3DutchOrderReactor data structures
struct OrderInfo {
    address reactor;
    address swapper;
    uint256 nonce;
    uint256 deadline;
    address additionalValidationContract;
    bytes additionalValidationData;
}

struct InputToken {
    address token;
    uint256 amount;
    uint256 maxAmount;
}

struct OutputToken {
    address token;
    uint256 amount;
    address recipient;
}

struct ResolvedOrder {
    OrderInfo info;
    InputToken input;
    OutputToken[] outputs;
    bytes sig;
    bytes32 hash;
}

struct SignedOrder {
    bytes order;
    bytes sig;
}

interface IReactorCallback {
    function reactorCallback(ResolvedOrder[] calldata resolvedOrders, bytes calldata callbackData) external;
}

interface IReactor {
    function executeWithCallback(SignedOrder calldata order, bytes calldata callbackData) external payable;
    function executeBatchWithCallback(SignedOrder[] calldata orders, bytes calldata callbackData) external payable;
}

interface ITapeRouterUnified {
    function executePlan(
        bytes calldata packedPlan,
        bytes calldata signature
    ) external payable returns (uint256[] memory netUserOuts, uint256[] memory totalFees);
}

interface IWETH9 {
    function withdraw(uint256 wad) external;
    function balanceOf(address owner) external view returns (uint256);
}

/**
 * @title TapeUniswapXFiller
 * @notice Zero-inventory UniswapX IReactorCallback adapter that settles Dutch_V3 orders
 *         atomically through TapeRouterUnified (v3 + hooked v4 flash-accounting router)
 *         and sweeps 100% of realized filler surplus directly to the Tape Safe treasury.
 *
 * Security invariants:
 *   1. Owned by the 2-of-3 Tape Safe multisig (Ownable2Step).
 *   2. `executeFill` / `executeBatchFill` strictly enforce `onlyExecutor` (`allowedExecutors` or `owner()`).
 *   3. `reactorCallback` strictly enforces BOTH `allowedReactors[msg.sender]` AND an EIP-1153
 *      transient execution context lock (`keccak256(callbackData)`), preventing replay or
 *      callback hijacking outside an authorized `executeFill` call.
 *   4. Exact-amount approvals only (no lingering router or reactor approvals).
 *   5. 100% treasury surplus capture & zero residual custody: any 50/50 router drift fee
 *      goes directly to `TapeRouterUnified.protocolTreasury` (Safe) and 100% of remaining
 *      output surplus + input dust sweeps to `treasury` (Safe).
 */
contract TapeUniswapXFiller is IReactorCallback, Ownable2Step {
    using SafeERC20 for IERC20;

    /// @dev EIP-1153 transient storage slot holding `keccak256(callbackData)` during active fill
    bytes32 private constant TRANSIENT_CALLBACK_HASH_SLOT =
        keccak256("tape.uniswapx.filler.transient.callback.hash");

    /// @notice Immutable canonical TapeRouterUnified v2.7 (Robinhood Chain 4663)
    address public immutable tapeRouter;

    /// @notice Canonical WETH9 on Robinhood Chain 4663 (for native ETH output unwrapping)
    address public immutable weth;

    /// @notice Safe multisig treasury receiving 100% of realized filler surplus
    address public treasury;

    /// @notice Allowlisted UniswapX Reactors permitted to invoke `reactorCallback`
    mapping(address => bool) public allowedReactors;

    /// @notice Authorized off-chain solver executor EOAs permitted to trigger `executeFill`
    mapping(address => bool) public allowedExecutors;

    error UnauthorizedReactor(address caller);
    error UnauthorizedExecutor(address caller);
    error UnauthorizedCallbackContext();
    error ZeroAddress();
    error InsufficientOutputForReactor(address token, uint256 balance, uint256 required);
    error EthTransferFailed();

    event ReactorUpdated(address indexed reactor, bool allowed);
    event ExecutorUpdated(address indexed executor, bool allowed);
    event TreasuryUpdated(address indexed oldTreasury, address indexed newTreasury);
    event OrderFilled(
        address indexed reactor,
        bytes32 indexed orderHash,
        address indexed outputToken,
        uint256 requiredOut,
        uint256 surplusSwept
    );

    constructor(
        address initialOwner,
        address _treasury,
        address _tapeRouter,
        address _weth,
        address _initialReactor,
        address _initialExecutor
    ) Ownable(initialOwner) {
        if (
            initialOwner == address(0) ||
            _treasury == address(0) ||
            _tapeRouter == address(0) ||
            _weth == address(0) ||
            _initialReactor == address(0)
        ) {
            revert ZeroAddress();
        }
        treasury = _treasury;
        tapeRouter = _tapeRouter;
        weth = _weth;
        allowedReactors[_initialReactor] = true;
        emit ReactorUpdated(_initialReactor, true);

        if (_initialExecutor != address(0)) {
            allowedExecutors[_initialExecutor] = true;
            emit ExecutorUpdated(_initialExecutor, true);
        }
    }

    modifier onlyExecutor() {
        if (!allowedExecutors[msg.sender] && msg.sender != owner()) {
            revert UnauthorizedExecutor(msg.sender);
        }
        _;
    }

    // -------------------------------------------------------------------------
    // Admin (Safe Multisig Owner Only)
    // -------------------------------------------------------------------------

    function setReactor(address reactor, bool allowed) external onlyOwner {
        if (reactor == address(0)) revert ZeroAddress();
        allowedReactors[reactor] = allowed;
        emit ReactorUpdated(reactor, allowed);
    }

    function setExecutor(address executor, bool allowed) external onlyOwner {
        if (executor == address(0)) revert ZeroAddress();
        allowedExecutors[executor] = allowed;
        emit ExecutorUpdated(executor, allowed);
    }

    function setTreasury(address newTreasury) external onlyOwner {
        if (newTreasury == address(0)) revert ZeroAddress();
        address old = treasury;
        treasury = newTreasury;
        emit TreasuryUpdated(old, newTreasury);
    }

    function rescueTokens(address token, uint256 amount) external onlyOwner {
        if (token == address(0)) {
            (bool ok,) = treasury.call{value: amount}("");
            if (!ok) revert EthTransferFailed();
        } else {
            IERC20(token).safeTransfer(treasury, amount);
        }
    }

    // -------------------------------------------------------------------------
    // Authorized Executor Entrypoints (with EIP-1153 Transient Lock)
    // -------------------------------------------------------------------------

    /// @notice Fills a single UniswapX Dutch_V3 order via `V3DutchOrderReactor.executeWithCallback`
    function executeFill(
        address reactor,
        SignedOrder calldata order,
        bytes calldata callbackData
    ) external payable onlyExecutor {
        if (!allowedReactors[reactor]) revert UnauthorizedReactor(reactor);
        bytes32 expectedHash = keccak256(callbackData);
        _setTransientCallbackHash(expectedHash);
        IReactor(reactor).executeWithCallback{value: msg.value}(order, callbackData);
        _setTransientCallbackHash(bytes32(0));
    }

    /// @notice Fills a batch of UniswapX Dutch_V3 orders atomically
    function executeBatchFill(
        address reactor,
        SignedOrder[] calldata orders,
        bytes calldata callbackData
    ) external payable onlyExecutor {
        if (!allowedReactors[reactor]) revert UnauthorizedReactor(reactor);
        bytes32 expectedHash = keccak256(callbackData);
        _setTransientCallbackHash(expectedHash);
        IReactor(reactor).executeBatchWithCallback{value: msg.value}(orders, callbackData);
        _setTransientCallbackHash(bytes32(0));
    }

    // -------------------------------------------------------------------------
    // UniswapX IReactorCallback
    // -------------------------------------------------------------------------

    /**
     * @notice Invoked by `V3DutchOrderReactor` immediately after Permit2 transfers
     *         the swapper's `input.amount` into this contract.
     *
     * @param resolvedOrders Decayed orders resolved at execution block by the Reactor.
     * @param callbackData   ABI-encoded `(bytes packedPlan, bytes signature)` for `TapeRouterUnified`.
     */
    function reactorCallback(
        ResolvedOrder[] calldata resolvedOrders,
        bytes calldata callbackData
    ) external override {
        if (!allowedReactors[msg.sender]) revert UnauthorizedReactor(msg.sender);

        // Enforce active EIP-1153 transient execution lock bound to exact callbackData
        bytes32 expectedHash = _getTransientCallbackHash();
        if (expectedHash == bytes32(0) || expectedHash != keccak256(callbackData)) {
            revert UnauthorizedCallbackContext();
        }
        // Consume transient lock immediately (single-use per executeFill invocation)
        _setTransientCallbackHash(bytes32(0));

        // 1. Exact-amount approval to TapeRouterUnified for every input leg pulled by Permit2
        uint256 orderCount = resolvedOrders.length;
        for (uint256 i = 0; i < orderCount;) {
            address inToken = resolvedOrders[i].input.token;
            uint256 inAmount = resolvedOrders[i].input.amount;
            if (inToken != address(0) && inAmount > 0) {
                uint256 currentAllowance = IERC20(inToken).allowance(address(this), tapeRouter);
                IERC20(inToken).forceApprove(tapeRouter, currentAllowance + inAmount);
            }
            unchecked { ++i; }
        }

        // 2. Decode signed TapeRouterUnified plan and execute atomic v3 + hooked v4 split
        (bytes memory packedPlan, bytes memory signature) = abi.decode(callbackData, (bytes, bytes));
        ITapeRouterUnified(tapeRouter).executePlan(packedPlan, signature);

        // 3. Settle Reactor output obligations and sweep 100% of surplus directly to Safe treasury
        address _treasury = treasury;
        for (uint256 i = 0; i < orderCount;) {
            ResolvedOrder calldata ord = resolvedOrders[i];
            uint256 outLen = ord.outputs.length;

            for (uint256 j = 0; j < outLen;) {
                address outToken = ord.outputs[j].token;
                uint256 reqAmount = ord.outputs[j].amount;

                if (outToken == address(0)) {
                    uint256 ethBal = address(this).balance;
                    if (ethBal < reqAmount) {
                        uint256 shortfall = reqAmount - ethBal;
                        uint256 wethBal = IWETH9(weth).balanceOf(address(this));
                        if (wethBal < shortfall) {
                            revert InsufficientOutputForReactor(address(0), ethBal + wethBal, reqAmount);
                        }
                        IWETH9(weth).withdraw(shortfall);
                    }
                    (bool ok,) = msg.sender.call{value: reqAmount}("");
                    if (!ok) revert EthTransferFailed();

                    uint256 ethSurplus = address(this).balance;
                    if (ethSurplus > 0) {
                        (bool okT,) = _treasury.call{value: ethSurplus}("");
                        if (!okT) revert EthTransferFailed();
                    }
                    emit OrderFilled(msg.sender, ord.hash, address(0), reqAmount, ethSurplus);
                } else {
                    uint256 bal = IERC20(outToken).balanceOf(address(this));
                    if (bal < reqAmount) {
                        revert InsufficientOutputForReactor(outToken, bal, reqAmount);
                    }
                    uint256 curReactorAllow = IERC20(outToken).allowance(address(this), msg.sender);
                    IERC20(outToken).forceApprove(msg.sender, curReactorAllow + reqAmount);

                    uint256 totalRequiredForToken = curReactorAllow + reqAmount;
                    uint256 surplus = bal > totalRequiredForToken ? bal - totalRequiredForToken : 0;
                    if (surplus > 0) {
                        IERC20(outToken).safeTransfer(_treasury, surplus);
                    }
                    emit OrderFilled(msg.sender, ord.hash, outToken, reqAmount, surplus);
                }
                unchecked { ++j; }
            }

            // 4. Zero any lingering router approval and sweep any residual input dust to Safe
            address inToken = ord.input.token;
            if (inToken != address(0)) {
                if (IERC20(inToken).allowance(address(this), tapeRouter) != 0) {
                    IERC20(inToken).forceApprove(tapeRouter, 0);
                }
                uint256 inDust = IERC20(inToken).balanceOf(address(this));
                uint256 reactorClaim = IERC20(inToken).allowance(address(this), msg.sender);
                if (inDust > reactorClaim) {
                    IERC20(inToken).safeTransfer(_treasury, inDust - reactorClaim);
                }
            }

            unchecked { ++i; }
        }
    }

    function _setTransientCallbackHash(bytes32 value) internal {
        bytes32 slot = TRANSIENT_CALLBACK_HASH_SLOT;
        assembly {
            tstore(slot, value)
        }
    }

    function _getTransientCallbackHash() internal view returns (bytes32 value) {
        bytes32 slot = TRANSIENT_CALLBACK_HASH_SLOT;
        assembly {
            value := tload(slot)
        }
    }

    receive() external payable {}
}
