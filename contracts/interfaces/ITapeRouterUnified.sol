// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

interface IMsgSender {
    function msgSender() external view returns (address);
}

interface IWETH {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}

interface IExttload {
    function exttload(bytes32 slot) external view returns (bytes32 value);
}

interface IPoolManager {
    struct PoolKey {
        address currency0;
        address currency1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    struct SwapParams {
        bool zeroForOne;
        int256 amountSpecified;
        uint160 sqrtPriceLimitX96;
    }

    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256 delta);
    function sync(address currency) external;
    function settle() external payable returns (uint256 paid);
    function take(address currency, address to, uint256 amount) external;
    function clear(address currency, uint256 amount) external;
    function currencyDelta(address account, address currency) external view returns (int256);
}

interface ITapeRouterUnified is IMsgSender {
    // =========================================================================
    // STRUCTS (For off-chain typing and SDKs)
    // =========================================================================

    struct InputLeg {
        address tokenIn;
        uint128 amountIn;
    }

    struct OutputLeg {
        address tokenOut;
        uint128 minBaselineOut;
        uint128 minUserOut;
        uint128 quotedUserOut;
    }

    struct RouteStep {
        uint8 actionOpcode;
        address target;
        address approvalToken;
        uint128 approvalAmount;
        bytes callData;
    }

    struct V4PoolKey {
        address currency0;
        address currency1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    struct V4SwapParams {
        bool zeroForOne;
        int256 amountSpecified;
        uint160 sqrtPriceLimitX96;
    }

    struct V4FlashChain {
        V4PoolKey[] poolKeys;
        V4SwapParams[] swapParams;
        bytes[] hookData;
        address currencyIn;
        address currencyOut;
        address recipient;
    }

    // =========================================================================
    // EVENTS
    // =========================================================================

    event TapePlanExecuted(
        address indexed sender,
        address indexed partner,
        uint256 inputCount,
        uint256 outputCount,
        uint256 totalProtocolFee,
        uint256 totalPartnerFee
    );

    event TapeExecutionDriftCaptured(
        address indexed user,
        address indexed tokenOut,
        uint256 quotedUserOut,
        uint256 actualOut,
        uint256 driftProtocolFee,
        uint256 driftPartnerFee
    );

    event TargetActivated(address indexed target);
    event TargetSelectorActivated(address indexed target, bytes4 indexed selector);
    event TargetSelectorRevoked(address indexed target, bytes4 indexed selector);
    event ProtocolTreasuryUpdated(address indexed oldTreasury, address indexed newTreasury);
    event QuoteSignerUpdated(address indexed signer, bool isAuthorized);
    event UnsignedFallbackUpdated(bool enabled);
    event PartnerStatusUpdated(address indexed partner, bool isApproved);
    event PartnerSurplusShareUpdated(address indexed partnerTreasury, uint16 shareBps);
    event DriftConfigUpdated(uint256 shareBps);
    event MinDriftThresholdUpdated(address indexed token, uint256 threshold);

    // =========================================================================
    // ERRORS
    // =========================================================================

    error ZeroAddress();
    error ZeroAmount();
    error ZeroSelector();
    error ExpiredDeadline();
    error UnauthorizedSender();
    error NonceAlreadyUsed(address sender, uint64 nonce);
    error InvalidQuoteSignature();
    error ArrayLengthMismatch();
    error EmptyPlan();
    error MalformedCalldataLength(uint256 expected, uint256 actual);
    error TargetNotApproved(address target);
    error SelectorNotApproved(address target, bytes4 selector);
    error ForbiddenSelector(bytes4 selector);
    error ForbiddenTarget(address target);
    error UnauthorizedCallback(address caller);
    error InsufficientUserOutput(address tokenOut, uint256 actualOut, uint256 minUserOut);
    error StrandedBalanceSpent(address token);
    error ReentrancyGuardReentrantCall();
    error InvalidDriftShareBps(uint256 shareBps);
    error InvalidPartnerSurplusShareBps(uint16 shareBps);
    error PartnerFeeExceedsCap(uint16 partnerFeeBps, uint16 maxPartnerFeeBps);
    error ExecutionFailed(bytes reason);
    error InsufficientMsgValue(uint256 required, uint256 actual);
    error ETHTransferFailed();

    // =========================================================================
    // CORE UNIFIED ENTRYPOINT
    // =========================================================================

    function executePlan(bytes calldata packedPlan, bytes calldata signature)
        external
        payable
        returns (uint256[] memory netUserOuts, uint256[] memory totalFees);

    function isQuoteSigner(address signer) external view returns (bool);
    function unsignedFallbackEnabled() external view returns (bool);
    function setQuoteSigner(address signer, bool authorized) external;
    function setUnsignedFallback(bool enabled) external;
    function partnerSurplusShareBps(address partnerTreasury) external view returns (uint16);
    function setPartnerSurplusShare(address partnerTreasury, uint16 shareBps) external;
    function setApprovedPartner(address partner, bool isApproved) external;
}
