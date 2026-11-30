// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, console2} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {TapeRouterUnified} from "../contracts/TapeRouterUnified.sol";
import {ITapeRouterUnified, IMsgSender, IPoolManager} from "../contracts/interfaces/ITapeRouterUnified.sol";

contract MockIsolatedToken is ERC20 {
    uint8 private _dec;
    constructor(string memory name, string memory symbol, uint8 dec) ERC20(name, symbol) {
        _dec = dec;
    }
    function decimals() public view override returns (uint8) {
        return _dec;
    }
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/**
 * @notice Mock Uniswap v4 PoolManager simulating single-lock multi-hop flash chaining,
 *         flash accounting deltas, and residual hook dust clearing.
 */
contract MockV4PoolManager is IPoolManager {
    using SafeERC20 for IERC20;

    mapping(address => mapping(address => int256)) public deltas;
    uint256 public clearCallCount;
    uint256 public swapCallCount;

    function unlock(bytes calldata data) external override returns (bytes memory) {
        return TapeRouterUnified(payable(msg.sender)).unlockCallback(data);
    }

    function swap(
        PoolKey memory key,
        SwapParams memory params,
        bytes calldata hookData
    ) external override returns (int256 delta) {
        swapCallCount++;
        hookData;

        // Simulate a 1-to-1 swap with 5 wei residual hook fee dust left in PoolManager
        address tokenIn = params.zeroForOne ? key.currency0 : key.currency1;
        address tokenOut = params.zeroForOne ? key.currency1 : key.currency0;

        uint256 absSpecified = params.amountSpecified < 0
            ? uint256(-params.amountSpecified)
            : uint256(params.amountSpecified);

        // Flash accounting: debit tokenIn, credit tokenOut
        deltas[msg.sender][tokenIn] -= int256(absSpecified);
        deltas[msg.sender][tokenOut] += int256(absSpecified);

        // Add 3 wei residual dust (<= 10 wei) on intermediate token when hook is present
        if (key.hooks != address(0)) {
            deltas[msg.sender][key.currency0] += 3;
        }

        int128 amount0 = params.zeroForOne ? int128(int256(absSpecified)) : -int128(int256(absSpecified));
        int128 amount1 = params.zeroForOne ? -int128(int256(absSpecified)) : int128(int256(absSpecified));
        delta = (int256(amount0) << 128) | int256(uint256(uint128(amount1)));
    }

    function sync(address currency) external override {
        currency;
    }

    function settle() external payable override returns (uint256 paid) {
        paid = 0;
    }

    function take(address currency, address to, uint256 amount) external override {
        deltas[msg.sender][currency] -= int256(amount);
        IERC20(currency).safeTransfer(to, amount);
    }

    function clear(address currency, uint256 amount) external override {
        clearCallCount++;
        deltas[msg.sender][currency] -= int256(amount);
    }

    function currencyDelta(address account, address currency) external view override returns (int256) {
        return deltas[account][currency];
    }
}

/**
 * @notice Mock User-Aware Hook checking IMsgSender
 */
contract MockUserAwareHook {
    address public lastDetectedSwapper;

    function inspectSwapper(address router) external returns (address) {
        lastDetectedSwapper = IMsgSender(router).msgSender();
        return lastDetectedSwapper;
    }
}

contract MockGenericDex {
    function executeSwap(address token, address to, uint256 amount) external {
        MockIsolatedToken(token).mint(to, amount);
    }
}

/**
 * @title TapeRouterIsolatedVenuesTest
 * @notice Tests isolated venue execution:
 *         1. Deterministic Uniswap v3 CREATE2 callback verification across all fee tiers (1 bp, 5 bps, 30 bps, 100 bps)
 *         2. Uniswap v4 single-lock multi-hop flash chaining with dust clearing (<= 10 wei)
 *         3. IMsgSender transient storage reflection
 *         4. Permissionless OPCODE_GENERIC execution with dangerous selector blocklist enforcement
 */
contract TapeRouterIsolatedVenuesTest is Test {
    using SafeERC20 for IERC20;

    TapeRouterUnified public router;
    MockIsolatedToken public usdg;
    MockIsolatedToken public weth;
    MockIsolatedToken public hookToken;
    MockV4PoolManager public poolManager;
    MockUserAwareHook public userHook;

    address public owner = makeAddr("owner");
    address public treasury = makeAddr("treasury");
    address public user = makeAddr("user");
    address public quoteSigner;
    uint256 public signerPk = 0xA11CE;

    function setUp() public {
        quoteSigner = vm.addr(signerPk);

        usdg = new MockIsolatedToken("USDG", "USDG", 6);
        weth = new MockIsolatedToken("WETH", "WETH", 18);
        hookToken = new MockIsolatedToken("HOOK", "HOOK", 18);
        userHook = new MockUserAwareHook();

        address[] memory targets = new address[](0);
        bytes4[][] memory selectors = new bytes4[][](0);

        vm.prank(owner);
        router = new TapeRouterUnified(
            owner,
            treasury,
            quoteSigner,
            address(0),
            address(0),
            address(0),
            targets,
            selectors
        );

        // Etch MockV4PoolManager at canonical address
        MockV4PoolManager deployedPm = new MockV4PoolManager();
        vm.etch(router.CANONICAL_POOL_MANAGER(), address(deployedPm).code);
        poolManager = MockV4PoolManager(router.CANONICAL_POOL_MANAGER());

        // Fund poolManager with tokens for take() calls
        weth.mint(address(poolManager), 1000 * 1e18);
        hookToken.mint(address(poolManager), 1000 * 1e18);

        // Fund user
        usdg.mint(user, 100_000 * 1e6);
        vm.prank(user);
        usdg.approve(address(router), type(uint256).max);
    }

    // =========================================================================
    // 1. Uniswap v3 Deterministic CREATE2 Verification across All Fee Tiers
    // =========================================================================

    function test_UniswapV3_CREATE2_DeterministicAddress_AllTiers() public view {
        uint24[4] memory tiers = [uint24(100), uint24(500), uint24(3000), uint24(10000)];
        address factory = router.CANONICAL_V3_FACTORY();

        for (uint256 i = 0; i < tiers.length; i++) {
            address computed = router.computeV3PoolAddress(factory, address(usdg), address(weth), tiers[i]);
            assertTrue(computed != address(0), "Pool address must not be zero");

            // Verify order independence
            address computedRev = router.computeV3PoolAddress(factory, address(weth), address(usdg), tiers[i]);
            assertEq(computed, computedRev, "Pool address must be token-order independent");
        }
    }

    function test_UniswapV3_Callback_UnauthorizedCaller_Reverts() public {
        vm.expectRevert();
        router.uniswapV3SwapCallback(100, 0, abi.encode(address(usdg), address(weth), uint24(500)));
    }

    // =========================================================================
    // 2. Uniswap v4 Single-Lock Multi-Hop Flash Chaining & Dust Clearing
    // =========================================================================

    function test_UniswapV4_SingleLock_MultiHop_FlashChaining() public {
        // Construct 2-hop chained route: USDG -> WETH -> HookToken
        ITapeRouterUnified.V4PoolKey[] memory keys = new ITapeRouterUnified.V4PoolKey[](2);
        keys[0] = ITapeRouterUnified.V4PoolKey({
            currency0: address(usdg) < address(weth) ? address(usdg) : address(weth),
            currency1: address(usdg) < address(weth) ? address(weth) : address(usdg),
            fee: 500,
            tickSpacing: 10,
            hooks: address(0)
        });
        keys[1] = ITapeRouterUnified.V4PoolKey({
            currency0: address(weth) < address(hookToken) ? address(weth) : address(hookToken),
            currency1: address(weth) < address(hookToken) ? address(hookToken) : address(weth),
            fee: 3000,
            tickSpacing: 60,
            hooks: address(userHook)
        });

        ITapeRouterUnified.V4SwapParams[] memory params = new ITapeRouterUnified.V4SwapParams[](2);
        params[0] = ITapeRouterUnified.V4SwapParams({
            zeroForOne: address(usdg) < address(weth),
            amountSpecified: -int256(1000 * 1e6), // exact input 1000 USDG
            sqrtPriceLimitX96: 0
        });
        params[1] = ITapeRouterUnified.V4SwapParams({
            zeroForOne: address(weth) < address(hookToken),
            amountSpecified: 0, // dynamic chain from hop 0
            sqrtPriceLimitX96: 0
        });

        bytes[] memory hookData = new bytes[](2);
        hookData[0] = "";
        hookData[1] = "";

        ITapeRouterUnified.V4FlashChain memory chain = ITapeRouterUnified.V4FlashChain({
            poolKeys: keys,
            swapParams: params,
            hookData: hookData,
            currencyIn: address(usdg),
            currencyOut: address(hookToken),
            recipient: user
        });

        bytes memory unlockData = abi.encode(chain);

        // Mint USDG to router to simulate input pull
        usdg.mint(address(router), 1000 * 1e6);

        // Execute unlock through mock PoolManager
        vm.prank(address(poolManager));
        bytes memory ret = router.unlockCallback(unlockData);
        assertEq(ret, unlockData, "Callback must return input data");

        // Verify that 2 hops executed in a single lock
        assertEq(poolManager.swapCallCount(), 2, "Must execute both hops");

        // Verify that residual hook dust (3 wei) was cleared
        assertTrue(poolManager.clearCallCount() > 0, "Must call clear() for residual hook dust <= 10 wei");
    }

    // =========================================================================
    // 3. IMsgSender Transient Swapper Reflection
    // =========================================================================

    function test_IMsgSender_ReturnsCallerWhenIdle() public view {
        address swapper = router.msgSender();
        assertEq(swapper, address(this), "Must return msg.sender when idle");
    }

    // =========================================================================
    // 4. Permissionless Generic Calls & Forbidden Selector Blocklist
    // =========================================================================

    function test_GenericCall_Permissionless_NonAllowlistedTarget_Succeeds() public {
        MockIsolatedToken token = new MockIsolatedToken("TEST", "TEST", 18);
        MockGenericDex dex = new MockGenericDex();

        // Mint and transfer through arbitrary permissionless target
        bytes memory callData = abi.encodeWithSelector(
            MockGenericDex.executeSwap.selector,
            address(token),
            address(router),
            100 * 1e18
        );

        // Target is not on any allowlist
        assertFalse(router.approvedTargets(address(dex)), "Target must not be pre-approved");

        // Construct a plan executing swap through permissionless dex
        ITapeRouterUnified.InputLeg[] memory inputs = new ITapeRouterUnified.InputLeg[](1);
        inputs[0] = ITapeRouterUnified.InputLeg({tokenIn: address(usdg), amountIn: 10 * 1e6});

        ITapeRouterUnified.OutputLeg[] memory outputs = new ITapeRouterUnified.OutputLeg[](1);
        outputs[0] = ITapeRouterUnified.OutputLeg({
            tokenOut: address(token),
            minBaselineOut: 100 * 1e18,
            minUserOut: 100 * 1e18,
            quotedUserOut: 100 * 1e18
        });

        ITapeRouterUnified.RouteStep[] memory steps = new ITapeRouterUnified.RouteStep[](1);
        steps[0] = ITapeRouterUnified.RouteStep({
            actionOpcode: router.OPCODE_GENERIC_CALL(),
            target: address(dex),
            approvalToken: address(0),
            approvalAmount: 0,
            callData: callData
        });

        // Pack plan
        bytes memory packedPlan = abi.encodePacked(
            user,
            address(0),
            uint16(0),
            uint64(1),
            uint32(block.timestamp + 1000),
            uint8(1),
            uint8(1),
            uint8(1),
            address(usdg),
            uint128(10 * 1e6),
            address(token),
            uint128(100 * 1e18),
            uint128(100 * 1e18),
            uint128(100 * 1e18),
            router.OPCODE_GENERIC_CALL(),
            address(dex),
            address(0),
            uint128(0),
            uint16(callData.length),
            callData
        );

        // Enable unsigned fallback for fast execution
        vm.prank(owner);
        router.setUnsignedFallback(true);

        vm.prank(user);
        (uint256[] memory netUserOuts, ) = router.executePlan(packedPlan, "");
        assertEq(netUserOuts[0], 100 * 1e18, "Must deliver output successfully from non-allowlisted target");
    }

    function test_GenericCall_ForbiddenSelector_Permit_Reverts() public {
        bytes memory callData = abi.encodeWithSelector(bytes4(0xd505accf)); // permit selector

        ITapeRouterUnified.InputLeg[] memory inputs = new ITapeRouterUnified.InputLeg[](1);
        inputs[0] = ITapeRouterUnified.InputLeg({tokenIn: address(usdg), amountIn: 10 * 1e6});

        ITapeRouterUnified.OutputLeg[] memory outputs = new ITapeRouterUnified.OutputLeg[](1);
        outputs[0] = ITapeRouterUnified.OutputLeg({
            tokenOut: address(weth),
            minBaselineOut: 1 * 1e18,
            minUserOut: 1 * 1e18,
            quotedUserOut: 1 * 1e18
        });

        bytes memory packedPlan = abi.encodePacked(
            user,
            address(0),
            uint16(0),
            uint64(2),
            uint32(block.timestamp + 1000),
            uint8(1),
            uint8(1),
            uint8(1),
            address(usdg),
            uint128(10 * 1e6),
            address(weth),
            uint128(1 * 1e18),
            uint128(1 * 1e18),
            uint128(1 * 1e18),
            router.OPCODE_GENERIC_CALL(),
            address(usdg),
            address(0),
            uint128(0),
            uint16(callData.length),
            callData
        );

        vm.prank(owner);
        router.setUnsignedFallback(true);

        vm.prank(user);
        vm.expectRevert();
        router.executePlan(packedPlan, "");
    }
}
