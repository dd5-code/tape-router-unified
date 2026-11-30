// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {
    TapeUniswapXFiller,
    OrderInfo,
    SignedOrder,
    ResolvedOrder
} from "../contracts/src/TapeUniswapXFiller.sol";

// Exact UniswapX V3DutchOrderReactor structs for end-to-end mainnet fork execution
struct NonlinearDutchDecay {
    uint256 relativeBlocks;
    int256[] relativeAmounts;
}

struct V3DutchInput {
    address token;
    uint256 startAmount;
    NonlinearDutchDecay curve;
    uint256 maxAmount;
    uint256 adjustmentPerGweiBaseFee;
}

struct V3DutchOutput {
    address token;
    uint256 startAmount;
    NonlinearDutchDecay curve;
    address recipient;
    uint256 minAmount;
    uint256 adjustmentPerGweiBaseFee;
}

struct CosignerData {
    uint256 decayStartBlock;
    address exclusiveFiller;
    uint256 exclusivityOverrideBps;
    uint256 inputAmount;
    uint256[] outputAmounts;
}

struct V3DutchOrder {
    OrderInfo info;
    address cosigner;
    uint256 startingBaseFee;
    V3DutchInput baseInput;
    V3DutchOutput[] baseOutputs;
    CosignerData cosignerData;
    bytes cosignature;
}

interface ITapeRouterUnifiedAdmin {
    function setQuoteSigner(address signer, bool allowed) external;
    function minDriftThreshold(address token) external view returns (uint256);
    function owner() external view returns (address);
}

interface IPermit2Domain {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
}

interface IUniswapV3Pool {
    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1);
}

interface IUniswapV3QuoterV2 {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(
        QuoteExactInputSingleParams calldata params
    ) external returns (uint256 amountOut, uint160, uint32, uint256);
}

interface IUniswapV4Quoter {
    struct PoolKey {
        address currency0;
        address currency1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    struct QuoteExactSingleParams {
        PoolKey poolKey;
        bool zeroForOne;
        uint128 exactAmount;
        bytes hookData;
    }

    function quoteExactInputSingle(
        QuoteExactSingleParams calldata params
    ) external returns (uint256 amountOut, uint256 gasEstimate);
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

interface IPoolManagerUnlock {
    function unlock(bytes calldata data) external returns (bytes memory);
}

contract TapeUniswapXFillerForkTest is Test {
    // Live Robinhood Chain Mainnet (4663) canonical addresses
    address constant SAFE_OWNER = 0xAe5183f6b766719F18a3B3Bd01D6bCEfA5BacBE3;
    address constant TAPE_ROUTER = 0xF166a96D948b3DaD962B3678b4aA821713364Ee5;
    address constant V3_DUTCH_REACTOR = 0x000000007A1C8e570011EeDF86A2A35593013cBA;
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address constant V3_QUOTER_V2 = 0x33e885eD0Ec9bF04EcfB19341582aADCb4c8A9E7;
    address constant V4_QUOTER = 0x8Dc178eFB8111BB0973Dd9d722ebeFF267c98F94;
    address constant V3_USDG_NVDA_500 = 0xd4EB21209C4D6093f80B5b84f5C45cc093EA14a3;
    address constant USDG_WHALE = 0xc4fdfB0a8E6bB67Ff80AFF5De7DEF3EB40ef175b;

    address constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address constant NVDA = 0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC;

    // Permit2 + V3DutchOrder canonical EIP-712 typehashes
    bytes32 constant ORDER_INFO_TYPEHASH = keccak256(
        "OrderInfo(address reactor,address swapper,uint256 nonce,uint256 deadline,address additionalValidationContract,bytes additionalValidationData)"
    );
    bytes32 constant NONLINEAR_DECAY_TYPEHASH = keccak256(
        "NonlinearDutchDecay(uint256 relativeBlocks,int256[] relativeAmounts)"
    );
    bytes32 constant V3_DUTCH_INPUT_TYPEHASH = keccak256(
        "V3DutchInput(address token,uint256 startAmount,NonlinearDutchDecay curve,uint256 maxAmount,uint256 adjustmentPerGweiBaseFee)NonlinearDutchDecay(uint256 relativeBlocks,int256[] relativeAmounts)"
    );
    bytes32 constant V3_DUTCH_OUTPUT_TYPEHASH = keccak256(
        "V3DutchOutput(address token,uint256 startAmount,NonlinearDutchDecay curve,address recipient,uint256 minAmount,uint256 adjustmentPerGweiBaseFee)NonlinearDutchDecay(uint256 relativeBlocks,int256[] relativeAmounts)"
    );
    bytes32 constant V3_DUTCH_ORDER_TYPEHASH = keccak256(
        "V3DutchOrder(OrderInfo info,address cosigner,uint256 startingBaseFee,V3DutchInput baseInput,V3DutchOutput[] baseOutputs)NonlinearDutchDecay(uint256 relativeBlocks,int256[] relativeAmounts)OrderInfo(address reactor,address swapper,uint256 nonce,uint256 deadline,address additionalValidationContract,bytes additionalValidationData)V3DutchInput(address token,uint256 startAmount,NonlinearDutchDecay curve,uint256 maxAmount,uint256 adjustmentPerGweiBaseFee)V3DutchOutput(address token,uint256 startAmount,NonlinearDutchDecay curve,address recipient,uint256 minAmount,uint256 adjustmentPerGweiBaseFee)"
    );
    bytes32 constant TOKEN_PERMISSIONS_TYPEHASH = keccak256(
        "TokenPermissions(address token,uint256 amount)"
    );
    bytes32 constant PERMIT_WITNESS_TRANSFER_FROM_TYPEHASH = keccak256(
        "PermitWitnessTransferFrom(TokenPermissions permitted,address spender,uint256 nonce,uint256 deadline,V3DutchOrder witness)NonlinearDutchDecay(uint256 relativeBlocks,int256[] relativeAmounts)OrderInfo(address reactor,address swapper,uint256 nonce,uint256 deadline,address additionalValidationContract,bytes additionalValidationData)TokenPermissions(address token,uint256 amount)V3DutchInput(address token,uint256 startAmount,NonlinearDutchDecay curve,uint256 maxAmount,uint256 adjustmentPerGweiBaseFee)V3DutchOrder(OrderInfo info,address cosigner,uint256 startingBaseFee,V3DutchInput baseInput,V3DutchOutput[] baseOutputs)V3DutchOutput(address token,uint256 startAmount,NonlinearDutchDecay curve,address recipient,uint256 minAmount,uint256 adjustmentPerGweiBaseFee)"
    );

    // TapeRouterUnified v2.7 EIP-712 typehashes
    bytes32 constant INPUT_LEG_TYPEHASH = keccak256("InputLeg(address tokenIn,uint128 amountIn)");
    bytes32 constant OUTPUT_LEG_TYPEHASH = keccak256(
        "OutputLeg(address tokenOut,uint128 minBaselineOut,uint128 minUserOut,uint128 quotedUserOut)"
    );
    bytes32 constant ROUTE_STEP_TYPEHASH = keccak256(
        "RouteStep(uint8 actionOpcode,address target,address approvalToken,uint128 approvalAmount,bytes32 callDataHash)"
    );
    bytes32 constant PLAN_TYPEHASH = keccak256(
        "Plan(address sender,address partnerTreasury,uint16 partnerFeeBps,bytes32 inputsHash,bytes32 outputsHash,bytes32 instructionsHash,uint64 nonce,uint32 deadline)"
    );

    uint256 constant SWAPPER_PK = uint256(keccak256("tape-uniswapx-fork-test-swapper-2026"));
    uint256 constant COSIGNER_PK = 0xC0516;
    uint256 constant QUOTE_SIGNER_PK = 0x51643;
    uint256 constant KEEPER_PK = 0xBEEF1;

    address swapper;
    address cosigner;
    address quoteSigner;
    address keeper;

    TapeUniswapXFiller filler;

    function setUp() public {
        swapper = vm.addr(SWAPPER_PK);
        cosigner = vm.addr(COSIGNER_PK);
        quoteSigner = vm.addr(QUOTE_SIGNER_PK);
        keeper = vm.addr(KEEPER_PK);

        // Deploy TapeUniswapXFiller owned by live 2-of-3 Safe multisig
        filler = new TapeUniswapXFiller(
            SAFE_OWNER,
            SAFE_OWNER,
            TAPE_ROUTER,
            WETH,
            V3_DUTCH_REACTOR,
            keeper
        );

        // Authorize test quoteSigner on live TapeRouterUnified (fork-only Safe prank)
        vm.prank(SAFE_OWNER);
        ITapeRouterUnifiedAdmin(TAPE_ROUTER).setQuoteSigner(quoteSigner, true);

        // Fund swapper with $10 USDG from live whale and approve Permit2
        vm.prank(USDG_WHALE);
        IERC20(USDG).transfer(swapper, 10_000_000);

        vm.prank(swapper);
        IERC20(USDG).approve(PERMIT2, type(uint256).max);
    }

    function test_UnauthorizedReactorReverts() public {
        ResolvedOrder[] memory empty = new ResolvedOrder[](0);
        vm.prank(address(0xBAD));
        vm.expectRevert(abi.encodeWithSelector(TapeUniswapXFiller.UnauthorizedReactor.selector, address(0xBAD)));
        filler.reactorCallback(empty, "");
    }

    function test_UnauthorizedExecutorReverts() public {
        SignedOrder memory emptyOrder = SignedOrder({order: "", sig: ""});
        vm.prank(address(0xBAD1));
        vm.expectRevert(abi.encodeWithSelector(TapeUniswapXFiller.UnauthorizedExecutor.selector, address(0xBAD1)));
        filler.executeFill(V3_DUTCH_REACTOR, emptyOrder, "");
    }

    function test_ReactorCallbackWithoutExecuteFillReverts() public {
        // Even an allowlisted Reactor cannot invoke reactorCallback outside an active executeFill()
        ResolvedOrder[] memory empty = new ResolvedOrder[](0);
        vm.prank(V3_DUTCH_REACTOR);
        vm.expectRevert(TapeUniswapXFiller.UnauthorizedCallbackContext.selector);
        filler.reactorCallback(empty, "hijacked");
    }

    function test_PositiveDriftSplitStillCaptures100PercentToSafe() public {
        uint256 inV3 = 3_500_000;
        uint256 inV4 = 1_500_000;
        uint256 totalIn = inV3 + inV4;

        (uint256 v3Out,,,) = IUniswapV3QuoterV2(V3_QUOTER_V2).quoteExactInputSingle(
            IUniswapV3QuoterV2.QuoteExactInputSingleParams({
                tokenIn: USDG,
                tokenOut: NVDA,
                amountIn: inV3,
                fee: 500,
                sqrtPriceLimitX96: 0
            })
        );
        (uint256 v4Out,) = IUniswapV4Quoter(V4_QUOTER).quoteExactInputSingle(
            IUniswapV4Quoter.QuoteExactSingleParams({
                poolKey: IUniswapV4Quoter.PoolKey({
                    currency0: USDG,
                    currency1: NVDA,
                    fee: 3000,
                    tickSpacing: 60,
                    hooks: address(0)
                }),
                zeroForOne: true,
                exactAmount: uint128(inV4),
                hookData: ""
            })
        );
        uint256 grossOut = v3Out + v4Out;
        uint256 requiredSwapperOut = (grossOut * 9950) / 10000; // 50 bps filler spread

        // Force TapeRouterUnified positive drift > minDriftThreshold by setting quotedUserOut = requiredSwapperOut
        // Router sends 50% of (grossOut - requiredSwapperOut) to protocolTreasury (Safe)
        // Filler sweeps the other 50% directly to treasury (Safe) -> 100.00% total Safe capture!
        V3DutchOrder memory order = _buildAndSignDutchV3Order(totalIn, requiredSwapperOut);
        SignedOrder memory signedOrder = SignedOrder({
            order: abi.encode(order),
            sig: _signPermit2Order(order)
        });
        (bytes memory packedPlan, bytes memory planSig) = _buildSignedUnifiedPlan(
            inV3,
            inV4,
            requiredSwapperOut, // quotedUserOut == requiredSwapperOut -> triggers 50/50 router drift split
            requiredSwapperOut
        );

        uint256 swapperBefore = IERC20(NVDA).balanceOf(swapper);
        uint256 safeBefore = IERC20(NVDA).balanceOf(SAFE_OWNER);

        vm.prank(keeper);
        filler.executeFill(V3_DUTCH_REACTOR, signedOrder, abi.encode(packedPlan, planSig));

        uint256 swapperGot = IERC20(NVDA).balanceOf(swapper) - swapperBefore;
        uint256 safeGot = IERC20(NVDA).balanceOf(SAFE_OWNER) - safeBefore;

        assertEq(swapperGot, requiredSwapperOut, "Swapper must receive exact requiredSwapperOut");
        assertEq(safeGot, grossOut - requiredSwapperOut, "Safe must capture 100.00% of total surplus (router 50% drift + filler 50% sweep)");
        assertEq(IERC20(NVDA).balanceOf(address(filler)), 0, "Zero filler residual");
        assertEq(IERC20(NVDA).balanceOf(TAPE_ROUTER), 0, "Zero router residual");
    }

    function test_EndToEndDutchV3FillThroughTapeRouterUnified() public {
        uint256 inV3 = 3_500_000; // $3.50 USDG via v3 5bps
        uint256 inV4 = 1_500_000; // $1.50 USDG via v4 30bps
        uint256 totalIn = inV3 + inV4; // $5.00 USDG

        // 1. Quote both legs on live fork state
        (uint256 v3Out,,,) = IUniswapV3QuoterV2(V3_QUOTER_V2).quoteExactInputSingle(
            IUniswapV3QuoterV2.QuoteExactInputSingleParams({
                tokenIn: USDG,
                tokenOut: NVDA,
                amountIn: inV3,
                fee: 500,
                sqrtPriceLimitX96: 0
            })
        );
        (uint256 v4Out,) = IUniswapV4Quoter(V4_QUOTER).quoteExactInputSingle(
            IUniswapV4Quoter.QuoteExactSingleParams({
                poolKey: IUniswapV4Quoter.PoolKey({
                    currency0: USDG,
                    currency1: NVDA,
                    fee: 3000,
                    tickSpacing: 60,
                    hooks: address(0)
                }),
                zeroForOne: true,
                exactAmount: uint128(inV4),
                hookData: ""
            })
        );
        uint256 grossOut = v3Out + v4Out;
        assertGt(grossOut, 0, "grossOut must be > 0");

        // Swapper asks for grossOut - 30 bps (leaving ~30 bps filler surplus for Tape Safe!)
        uint256 requiredSwapperOut = (grossOut * 9970) / 10000;

        // 2. Construct & sign real UniswapX V3DutchOrder (Permit2 + Cosigner)
        V3DutchOrder memory order = _buildAndSignDutchV3Order(totalIn, requiredSwapperOut);
        SignedOrder memory signedOrder = SignedOrder({
            order: abi.encode(order),
            sig: _signPermit2Order(order)
        });

        // 3. Construct & sign atomic hybrid v3 (0x81) + v4 (0xC2) TapeRouterUnified plan
        //    Sender is `address(filler)` because filler calls `TapeRouterUnified.executePlan`
        (bytes memory packedPlan, bytes memory planSig) = _buildSignedUnifiedPlan(
            inV3,
            inV4,
            grossOut,
            requiredSwapperOut
        );

        uint256 swapperNvdaBefore = IERC20(NVDA).balanceOf(swapper);
        uint256 safeNvdaBefore = IERC20(NVDA).balanceOf(SAFE_OWNER);

        // 4. Execute end-to-end fill:
        //    keeper -> TapeUniswapXFiller -> V3DutchOrderReactor -> Permit2 -> reactorCallback
        //           -> TapeRouterUnified (v3 + v4 split) -> swapper settled -> Safe profit swept
        vm.prank(keeper);
        uint256 gasBefore = gasleft();
        filler.executeFill(V3_DUTCH_REACTOR, signedOrder, abi.encode(packedPlan, planSig));
        uint256 gasUsed = gasBefore - gasleft();

        uint256 swapperNvdaGot = IERC20(NVDA).balanceOf(swapper) - swapperNvdaBefore;
        uint256 safeNvdaGot = IERC20(NVDA).balanceOf(SAFE_OWNER) - safeNvdaBefore;

        console2.log("End-to-End UniswapX Dutch_V3 Fill Gas:", gasUsed);
        console2.log("Swapper NVDA Received:", swapperNvdaGot);
        console2.log("Safe Treasury Surplus Swept (NVDA):", safeNvdaGot);

        // 5. Strict accounting & zero-custody invariants
        assertEq(swapperNvdaGot, requiredSwapperOut, "Swapper must receive exact required V3DutchOrder output");
        assertGt(safeNvdaGot, 0, "Safe treasury must receive positive filler surplus");
        assertEq(swapperNvdaGot + safeNvdaGot, grossOut, "100% of grossOut must go to swapper + Safe treasury");

        // Zero residual custody on TapeUniswapXFiller
        assertEq(IERC20(USDG).balanceOf(address(filler)), 0, "Filler USDG residual != 0");
        assertEq(IERC20(NVDA).balanceOf(address(filler)), 0, "Filler NVDA residual != 0");
        assertEq(address(filler).balance, 0, "Filler ETH residual != 0");
        assertEq(IERC20(USDG).allowance(address(filler), TAPE_ROUTER), 0, "Filler router allowance != 0");
        assertEq(IERC20(NVDA).allowance(address(filler), V3_DUTCH_REACTOR), 0, "Filler reactor allowance != 0");

        // Zero residual custody on TapeRouterUnified
        assertEq(IERC20(USDG).balanceOf(TAPE_ROUTER), 0, "Router USDG residual != 0");
        assertEq(IERC20(NVDA).balanceOf(TAPE_ROUTER), 0, "Router NVDA residual != 0");
    }

    function _buildAndSignDutchV3Order(
        uint256 inputAmt,
        uint256 outputAmt
    ) internal view returns (V3DutchOrder memory order) {
        int256[] memory emptyCurve = new int256[](0);
        V3DutchOutput[] memory outs = new V3DutchOutput[](1);
        outs[0] = V3DutchOutput({
            token: NVDA,
            startAmount: outputAmt,
            curve: NonlinearDutchDecay({relativeBlocks: 0, relativeAmounts: emptyCurve}),
            recipient: swapper,
            minAmount: outputAmt,
            adjustmentPerGweiBaseFee: 0
        });

        uint256[] memory outOverrides = new uint256[](1);
        outOverrides[0] = 0;

        order = V3DutchOrder({
            info: OrderInfo({
                reactor: V3_DUTCH_REACTOR,
                swapper: swapper,
                nonce: 424242,
                deadline: block.timestamp + 600,
                additionalValidationContract: address(0),
                additionalValidationData: ""
            }),
            cosigner: cosigner,
            startingBaseFee: block.basefee,
            baseInput: V3DutchInput({
                token: USDG,
                startAmount: inputAmt,
                curve: NonlinearDutchDecay({relativeBlocks: 0, relativeAmounts: emptyCurve}),
                maxAmount: inputAmt,
                adjustmentPerGweiBaseFee: 0
            }),
            baseOutputs: outs,
            cosignerData: CosignerData({
                decayStartBlock: block.number,
                exclusiveFiller: address(filler),
                exclusivityOverrideBps: 0,
                inputAmount: 0,
                outputAmounts: outOverrides
            }),
            cosignature: ""
        });

        bytes32 orderHash = _hashV3DutchOrder(order);
        bytes32 cosignerDigest = keccak256(
            abi.encodePacked(orderHash, block.chainid, abi.encode(order.cosignerData))
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(COSIGNER_PK, cosignerDigest);
        order.cosignature = abi.encodePacked(r, s, v);
    }

    function _signPermit2Order(V3DutchOrder memory order) internal view returns (bytes memory) {
        bytes32 witness = _hashV3DutchOrder(order);
        bytes32 tokenPermHash = keccak256(
            abi.encode(TOKEN_PERMISSIONS_TYPEHASH, order.baseInput.token, order.baseInput.maxAmount)
        );
        bytes32 structHash = keccak256(
            abi.encode(
                PERMIT_WITNESS_TRANSFER_FROM_TYPEHASH,
                tokenPermHash,
                V3_DUTCH_REACTOR,
                order.info.nonce,
                order.info.deadline,
                witness
            )
        );
        bytes32 domainSep = IPermit2Domain(PERMIT2).DOMAIN_SEPARATOR();
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSep, structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SWAPPER_PK, digest);
        return abi.encodePacked(r, s, v);
    }

    function _hashV3DutchOrder(V3DutchOrder memory o) internal pure returns (bytes32) {
        bytes32 infoHash = keccak256(
            abi.encode(
                ORDER_INFO_TYPEHASH,
                o.info.reactor,
                o.info.swapper,
                o.info.nonce,
                o.info.deadline,
                o.info.additionalValidationContract,
                keccak256(o.info.additionalValidationData)
            )
        );
        bytes32 inCurveHash = keccak256(
            abi.encode(NONLINEAR_DECAY_TYPEHASH, o.baseInput.curve.relativeBlocks, keccak256(abi.encodePacked(o.baseInput.curve.relativeAmounts)))
        );
        bytes32 inputHash = keccak256(
            abi.encode(
                V3_DUTCH_INPUT_TYPEHASH,
                o.baseInput.token,
                o.baseInput.startAmount,
                inCurveHash,
                o.baseInput.maxAmount,
                o.baseInput.adjustmentPerGweiBaseFee
            )
        );
        bytes32[] memory outHashes = new bytes32[](o.baseOutputs.length);
        for (uint256 i = 0; i < o.baseOutputs.length; i++) {
            bytes32 outCurveHash = keccak256(
                abi.encode(
                    NONLINEAR_DECAY_TYPEHASH,
                    o.baseOutputs[i].curve.relativeBlocks,
                    keccak256(abi.encodePacked(o.baseOutputs[i].curve.relativeAmounts))
                )
            );
            outHashes[i] = keccak256(
                abi.encode(
                    V3_DUTCH_OUTPUT_TYPEHASH,
                    o.baseOutputs[i].token,
                    o.baseOutputs[i].startAmount,
                    outCurveHash,
                    o.baseOutputs[i].recipient,
                    o.baseOutputs[i].minAmount,
                    o.baseOutputs[i].adjustmentPerGweiBaseFee
                )
            );
        }
        return keccak256(
            abi.encode(
                V3_DUTCH_ORDER_TYPEHASH,
                infoHash,
                o.cosigner,
                o.startingBaseFee,
                inputHash,
                keccak256(abi.encodePacked(outHashes))
            )
        );
    }

    function _buildSignedUnifiedPlan(
        uint256 inV3,
        uint256 inV4,
        uint256 grossOut,
        uint256 minUserOut
    ) internal view returns (bytes memory packedPlan, bytes memory sig) {
        bytes memory v3Call = abi.encodeCall(
            IUniswapV3Pool.swap,
            (TAPE_ROUTER, true, int256(inV3), 4295128740, abi.encode(USDG, NVDA, uint24(500)))
        );

        V4PoolKey[] memory pks = new V4PoolKey[](1);
        pks[0] = V4PoolKey({currency0: USDG, currency1: NVDA, fee: 3000, tickSpacing: 60, hooks: address(0)});
        V4SwapParams[] memory sps = new V4SwapParams[](1);
        sps[0] = V4SwapParams({zeroForOne: true, amountSpecified: -int256(inV4), sqrtPriceLimitX96: 4295128740});
        bytes[] memory hds = new bytes[](1);
        hds[0] = "";
        bytes memory v4Call = abi.encodeCall(
            IPoolManagerUnlock.unlock,
            (abi.encode(V4FlashChain({
                poolKeys: pks,
                swapParams: sps,
                hookData: hds,
                currencyIn: USDG,
                currencyOut: NVDA,
                recipient: TAPE_ROUTER
            })))
        );

        uint64 nonce = 999001;
        uint32 deadline = uint32(block.timestamp + 600);
        uint128 totalIn = uint128(inV3 + inV4);
        // Set quotedUserOut = grossOut so 100% of swap output returns to filler, then filler settles swapper & sweeps surplus to Safe
        uint128 quotedOut = uint128(grossOut);
        uint128 minOut = uint128(minUserOut);

        bytes32 inputsHash = keccak256(abi.encodePacked(keccak256(abi.encode(INPUT_LEG_TYPEHASH, USDG, uint256(totalIn)))));
        bytes32 outputsHash = keccak256(
            abi.encodePacked(
                keccak256(abi.encode(OUTPUT_LEG_TYPEHASH, NVDA, uint256(minOut), uint256(minOut), uint256(quotedOut)))
            )
        );
        bytes32 step0Hash = keccak256(
            abi.encode(ROUTE_STEP_TYPEHASH, uint256(0x81), V3_USDG_NVDA_500, address(0), uint256(0), keccak256(v3Call))
        );
        bytes32 step1Hash = keccak256(
            abi.encode(ROUTE_STEP_TYPEHASH, uint256(0xc2), POOL_MANAGER, address(0), uint256(0), keccak256(v4Call))
        );
        bytes32 instructionsHash = keccak256(abi.encodePacked(step0Hash, step1Hash));

        bytes32 domainSep = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("TapeRouterUnified"),
                keccak256("1"),
                uint256(4663),
                TAPE_ROUTER
            )
        );
        bytes32 planStructHash = keccak256(
            abi.encode(
                PLAN_TYPEHASH,
                address(filler),
                address(0),
                uint256(0),
                inputsHash,
                outputsHash,
                instructionsHash,
                uint256(nonce),
                uint256(deadline)
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSep, planStructHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(QUOTE_SIGNER_PK, digest);
        sig = abi.encodePacked(r, s, v);

        // Pack TapeRouterUnified v2.7 binary plan header + 1 input + 1 output + 2 compact steps (0x81 + 0xC2)
        packedPlan = abi.encodePacked(
            address(filler),     // 20B sender
            address(0),          // 20B partnerTreasury
            uint16(0),           // 2B  partnerFeeBps
            nonce,               // 8B  nonce
            deadline,            // 4B  deadline
            uint8(1),            // 1B  numInputs
            uint8(1),            // 1B  numOutputs
            uint8(2),            // 1B  numSteps
            // Input leg 0: tokenIn (20B) + amountIn (16B)
            USDG,
            totalIn,
            // Output leg 0: tokenOut (20B) + minBaselineOut (16B) + minUserOut (16B) + quotedUserOut (16B)
            NVDA,
            minOut,
            minOut,
            quotedOut,
            // Step 0: compact v3 (0x81) -> opcode (1B) + target (20B) + len (2B) + callData
            uint8(0x81),
            V3_USDG_NVDA_500,
            uint16(v3Call.length),
            v3Call,
            // Step 1: compact canonical PoolManager v4 (0xC2) -> opcode (1B) + len (2B) + callData
            uint8(0xc2),
            uint16(v4Call.length),
            v4Call,
            // Tail: 65B EIP-712 signature
            sig
        );
    }
}
