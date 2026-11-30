// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, console2} from "forge-std/Test.sol";
import {TapeRouterUnified} from "../contracts/TapeRouterUnified.sol";
import {TapeRouterUnifiedV2_5} from "../contracts/TapeRouterUnifiedV2_5.sol";
import {ITapeRouterUnified} from "../contracts/interfaces/ITapeRouterUnified.sol";
import {MockIsolatedToken} from "./TapeRouterIsolatedVenues.t.sol";

/**
 * @title TapeRouterUnifiedV2_5Test
 * @notice Invariant and integration test suite for TapeRouterUnifiedV2_5
 */
contract TapeRouterUnifiedV2_5Test is Test {
    TapeRouterUnifiedV2_5 public router;
    MockIsolatedToken public usdg;
    MockIsolatedToken public weth;

    address public owner = makeAddr("owner");
    address public treasury = makeAddr("treasury");
    address public quoteSigner = makeAddr("quoteSigner");

    function setUp() public {
        usdg = new MockIsolatedToken("USDG", "USDG", 6);
        weth = new MockIsolatedToken("WETH", "WETH", 18);

        address[] memory targets = new address[](0);
        bytes4[][] memory selectors = new bytes4[][](0);

        vm.prank(owner);
        router = new TapeRouterUnifiedV2_5(
            owner,
            treasury,
            quoteSigner,
            targets,
            selectors
        );
    }

    function test_Version_And_Constants() public view {
        assertEq(router.ROUTER_VERSION(), "unified.v2_6.permissionless");
        assertEq(router.V3_FACTORY(), 0x1f7d7550B1b028f7571E69A784071F0205FD2EfA);
        assertEq(router.POOL_MANAGER(), 0x8366a39CC670B4001A1121B8F6A443A643e40951);
        assertEq(router.WETH(), 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73);
    }

    function test_BytecodeSize_Under_24576_Limit() public view {
        uint256 bytecodeSize = address(router).code.length;
        console2.log("TapeRouterUnifiedV2_5 bytecode size (bytes):", bytecodeSize);
        assertTrue(bytecodeSize < 24576, "Bytecode size must be strictly < 24,576 bytes");
    }

    function test_ZeroPerPoolAllowlists_Requirement() public view {
        address randomPool = address(0x1234567890123456789012345678901234567890);
        // Pools are not pre-registered in allowlist mapping
        assertFalse(router.approvedTargets(randomPool), "Pools must not require manual allowlist");
    }

    function _buildSingleStepGenericPlan(
        address sender,
        address tokenIn,
        uint128 amountIn,
        address tokenOut,
        address target,
        bytes memory callData,
        uint64 nonce
    ) internal view returns (bytes memory) {
        bytes memory header = abi.encodePacked(
            sender,
            address(0),                 // partnerTreasury
            uint16(0),                  // partnerFeeBps
            nonce,
            uint32(block.timestamp + 600),
            uint8(1),                   // inputCount
            uint8(1),                   // outputCount
            uint8(1)                    // stepCount
        );

        bytes memory inputLeg = abi.encodePacked(tokenIn, amountIn);
        bytes memory outputLeg = abi.encodePacked(
            tokenOut,
            uint128(0),                 // minBaselineOut
            uint128(0),                 // minUserOut
            uint128(0)                  // quotedUserOut
        );
        bytes memory step = abi.encodePacked(
            router.OPCODE_GENERIC_CALL(),
            target,
            address(0),                 // approvalToken
            uint128(0),                 // approvalAmount
            uint16(callData.length),
            callData
        );

        return abi.encodePacked(header, inputLeg, outputLeg, step);
    }

    function test_GenericCall_Reverts_WhenTargetIsRouterSelf() public {
        address trader = makeAddr("traderSelfGuard");
        usdg.mint(trader, 1_000e6);

        vm.prank(owner);
        router.setUnsignedFallback(true);

        vm.prank(trader);
        usdg.approve(address(router), 1_000e6);

        // Attempt to call an arbitrary router function (e.g. setProtocolTreasury) via OPCODE_GENERIC_CALL
        bytes memory maliciousCall = abi.encodeWithSelector(
            router.setProtocolTreasury.selector,
            trader
        );
        bytes memory plan = _buildSingleStepGenericPlan(
            trader,
            address(usdg),
            100e6,
            address(weth),
            address(router),
            maliciousCall,
            1
        );

        vm.prank(trader);
        vm.expectRevert(
            abi.encodeWithSelector(ITapeRouterUnified.ForbiddenTarget.selector, address(router))
        );
        router.executePlan(plan, "");
    }

    function test_GenericCall_Reverts_WhenTargetIsPlanInputOrOutputToken() public {
        address trader = makeAddr("traderTokenGuard");
        usdg.mint(trader, 1_000e6);

        vm.prank(owner);
        router.setUnsignedFallback(true);

        vm.prank(trader);
        usdg.approve(address(router), 1_000e6);

        // Selector NOT in forbidden blocklist (e.g., custom mint or non-standard ERC20 method)
        bytes memory nonBlocklistedCall = abi.encodeWithSelector(
            bytes4(keccak256("customTokenHook(address,uint256)")),
            trader,
            uint256(100e6)
        );

        // 1. Target == input.tokenIn (USDG) -> must revert with ForbiddenTarget(address(usdg))
        bytes memory planTargetTokenIn = _buildSingleStepGenericPlan(
            trader,
            address(usdg),
            100e6,
            address(weth),
            address(usdg),
            nonBlocklistedCall,
            2
        );

        vm.prank(trader);
        vm.expectRevert(
            abi.encodeWithSelector(ITapeRouterUnified.ForbiddenTarget.selector, address(usdg))
        );
        router.executePlan(planTargetTokenIn, "");

        // 2. Target == output.tokenOut (WETH) -> must revert with ForbiddenTarget(address(weth))
        bytes memory planTargetTokenOut = _buildSingleStepGenericPlan(
            trader,
            address(usdg),
            100e6,
            address(weth),
            address(weth),
            nonBlocklistedCall,
            3
        );

        vm.prank(trader);
        vm.expectRevert(
            abi.encodeWithSelector(ITapeRouterUnified.ForbiddenTarget.selector, address(weth))
        );
        router.executePlan(planTargetTokenOut, "");
    }

    function test_MultiChain_Immutable_Factory_PoolManager_Parity() public {
        address baseV3Factory = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
        address basePoolManager = 0x498581fF718922c3f8e6A244956aF099B2652b2b;
        address baseWeth = 0x4200000000000000000000000000000000000006;

        address[] memory targets = new address[](0);
        bytes4[][] memory selectors = new bytes4[][](0);

        TapeRouterUnified baseRouter = new TapeRouterUnified(
            owner,
            treasury,
            quoteSigner,
            baseV3Factory,
            basePoolManager,
            baseWeth,
            targets,
            selectors
        );

        assertEq(baseRouter.V3_FACTORY(), baseV3Factory, "Base V3_FACTORY immutable mismatch");
        assertEq(baseRouter.POOL_MANAGER(), basePoolManager, "Base POOL_MANAGER immutable mismatch");
        assertEq(baseRouter.WETH(), baseWeth, "Base WETH immutable mismatch");
        assertTrue(address(baseRouter).code.length < 24576, "Multi-chain bytecode must stay < 24,576 bytes");
    }

    function test_NativeETH_V4Swap_CompactStep_And_ExcessRefund() public {
        MockNativeV4PoolManager pm = new MockNativeV4PoolManager();
        MockWETH9 mockWeth = new MockWETH9();
        usdg.mint(address(pm), 10_000e6);

        address[] memory targets = new address[](0);
        bytes4[][] memory selectors = new bytes4[][](0);

        vm.startPrank(owner);
        TapeRouterUnified nativeRouter = new TapeRouterUnified(
            owner,
            treasury,
            quoteSigner,
            address(0),
            address(pm),
            address(mockWeth),
            targets,
            selectors
        );
        nativeRouter.setUnsignedFallback(true);
        vm.stopPrank();

        address trader = makeAddr("nativeTrader");
        vm.deal(trader, 5 ether);

        // Build V4FlashChain: native ETH (address(0)) -> USDG
        ITapeRouterUnified.V4PoolKey[] memory keys = new ITapeRouterUnified.V4PoolKey[](1);
        keys[0] = ITapeRouterUnified.V4PoolKey({
            currency0: address(0),
            currency1: address(usdg),
            fee: 500,
            tickSpacing: 10,
            hooks: address(0)
        });
        ITapeRouterUnified.V4SwapParams[] memory params = new ITapeRouterUnified.V4SwapParams[](1);
        params[0] = ITapeRouterUnified.V4SwapParams({
            zeroForOne: true,
            amountSpecified: -int256(1 ether),
            sqrtPriceLimitX96: 0
        });
        bytes[] memory hData = new bytes[](1);
        hData[0] = "";

        ITapeRouterUnified.V4FlashChain memory chain = ITapeRouterUnified.V4FlashChain({
            poolKeys: keys,
            swapParams: params,
            hookData: hData,
            currencyIn: address(0),
            currencyOut: address(usdg),
            recipient: address(nativeRouter)
        });

        bytes memory unlockCall = abi.encodeWithSelector(
            bytes4(keccak256("unlock(bytes)")),
            abi.encode(chain)
        );

        // Ultra-compact step header: 3 bytes (FLAG_COMPACT_STEP | FLAG_CANONICAL_PM | OPCODE_V4_UNLOCK + uint16 len)
        uint8 compactOpcode = nativeRouter.FLAG_COMPACT_STEP() | nativeRouter.FLAG_CANONICAL_PM() | nativeRouter.OPCODE_V4_UNLOCK();
        bytes memory plan = abi.encodePacked(
            trader,
            address(0),
            uint16(0),
            uint64(42),
            uint32(block.timestamp + 600),
            uint8(1),
            uint8(1),
            uint8(1),
            address(0),                 // tokenIn = native ETH
            uint128(1 ether),           // amountIn = 1 ETH
            address(usdg),              // tokenOut = USDG
            uint128(3_000e6),           // minBaselineOut
            uint128(3_000e6),           // minUserOut
            uint128(3_150e6),           // quotedUserOut
            compactOpcode,              // 1B compact opcode
            uint16(unlockCall.length),  // 2B calldata length (saves 56 bytes vs legacy 59B step header!)
            unlockCall
        );

        // Send 1.5 ETH (0.5 ETH excess must be refunded atomically to trader)
        vm.prank(trader);
        (uint256[] memory outs, ) = nativeRouter.executePlan{value: 1.5 ether}(plan, "");

        assertEq(outs[0], 3_150e6, "Trader should receive 3,150 USDG");
        assertEq(usdg.balanceOf(trader), 3_150e6, "USDG balance mismatch");
        assertEq(trader.balance, 4 ether, "Excess 0.5 ETH must be atomically refunded to trader");
        assertEq(address(pm).balance, 1 ether, "PoolManager must receive 1 ETH via settle{value}");
    }

    function test_AutoWETH_Wrap_And_Unwrap_To_NativeETH() public {
        MockWETH9 mockWeth = new MockWETH9();
        MockWethEchoVenue echoVenue = new MockWethEchoVenue(address(mockWeth));

        address[] memory targets = new address[](0);
        bytes4[][] memory selectors = new bytes4[][](0);

        vm.startPrank(owner);
        TapeRouterUnified ethRouter = new TapeRouterUnified(
            owner,
            treasury,
            quoteSigner,
            address(0),
            address(0),
            address(mockWeth),
            targets,
            selectors
        );
        ethRouter.setUnsignedFallback(true);
        vm.stopPrank();

        address trader = makeAddr("wrapUnwrapTrader");
        vm.deal(trader, 3 ether);

        // Input is WETH (auto-wrapped from msg.value), Output is address(0) (auto-unwrapped WETH -> ETH)
        bytes memory swapCall = abi.encodeWithSelector(
            MockWethEchoVenue.bounceWeth.selector,
            uint256(1 ether)
        );
        bytes memory plan = abi.encodePacked(
            trader,
            address(0),
            uint16(0),
            uint64(99),
            uint32(block.timestamp + 600),
            uint8(1),
            uint8(1),
            uint8(1),
            address(mockWeth),          // tokenIn = WETH (auto-wrapped from msg.value!)
            uint128(1 ether),
            address(0),                 // tokenOut = native ETH (auto-unwrapped from WETH!)
            uint128(1 ether),
            uint128(1 ether),
            uint128(1 ether),
            ethRouter.OPCODE_GENERIC_CALL(),
            address(echoVenue),
            address(mockWeth),
            uint128(1 ether),
            uint16(swapCall.length),
            swapCall
        );

        vm.prank(trader);
        (uint256[] memory outs, ) = ethRouter.executePlan{value: 1.25 ether}(plan, "");

        assertEq(outs[0], 1 ether, "Trader must receive 1 native ETH unwrapped");
        assertEq(trader.balance, 3 ether, "Trader net ETH balance must reflect 1 ETH out + 0.25 ETH excess refund");
        assertEq(address(ethRouter).balance, 0, "Router must retain 0 ETH dust");
    }
}

contract MockWETH9 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function withdraw(uint256 amount) external {
        require(balanceOf[msg.sender] >= amount, "INSUFFICIENT_WETH");
        balanceOf[msg.sender] -= amount;
        (bool ok, ) = msg.sender.call{value: amount}("");
        require(ok, "ETH_SEND_FAIL");
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "INSUFFICIENT");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from] >= amount, "INSUFFICIENT");
        if (allowance[from][msg.sender] != type(uint256).max) {
            require(allowance[from][msg.sender] >= amount, "ALLOWANCE");
            allowance[from][msg.sender] -= amount;
        }
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract MockWethEchoVenue {
    address public immutable weth;
    constructor(address _weth) { weth = _weth; }
    function bounceWeth(uint256 amount) external {
        MockWETH9(weth).transferFrom(msg.sender, address(this), amount);
        MockWETH9(weth).transfer(msg.sender, amount);
    }
}

contract MockNativeV4PoolManager {
    mapping(address => mapping(address => int256)) public deltas;

    receive() external payable {}

    function unlock(bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = msg.sender.call(
            abi.encodeWithSignature("unlockCallback(bytes)", data)
        );
        require(ok, "UNLOCK_CB_FAIL");
        return ret;
    }

    function swap(
        ITapeRouterUnified.V4PoolKey memory key,
        ITapeRouterUnified.V4SwapParams memory params,
        bytes calldata
    ) external returns (int128, int128) {
        uint256 amountIn = uint256(-params.amountSpecified);
        uint256 amountOut = 3_150e6; // 1 ETH -> 3,150 USDG
        deltas[msg.sender][key.currency0] -= int256(amountIn);
        deltas[msg.sender][key.currency1] += int256(amountOut);
        return (-int128(int256(amountIn)), int128(int256(amountOut)));
    }

    function currencyDelta(address account, address currency) external view returns (int256) {
        return deltas[account][currency];
    }

    function sync(address) external {}

    function settle() external payable returns (uint256) {
        if (msg.value > 0) {
            deltas[msg.sender][address(0)] += int256(msg.value);
        }
        return msg.value;
    }

    function take(address currency, address to, uint256 amount) external {
        deltas[msg.sender][currency] -= int256(amount);
        if (currency == address(0)) {
            (bool ok, ) = to.call{value: amount}("");
            require(ok, "ETH_TAKE_FAIL");
        } else {
            MockIsolatedToken(currency).transfer(to, amount);
        }
    }

    function clear(address currency, uint256 amount) external {
        deltas[msg.sender][currency] -= int256(amount);
    }
}
