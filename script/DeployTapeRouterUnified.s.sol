// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {TapeRouterUnified} from "../contracts/TapeRouterUnified.sol";

/**
 * @title DeployTapeRouterUnified
 * @notice Production deployment script for TapeRouterUnified on Robinhood Chain Mainnet (Chain ID 4663)
 *         Initializes zero-custody router with immediate block-0 allowlist for SwapRouter02, UniversalRouter, and Uniswap v4 PoolManager.
 */
contract DeployTapeRouterUnified is Script {
    // Canonical Robinhood Chain Mainnet Deployments (Chain ID 4663)
    address public constant SWAP_ROUTER_02       = 0xCaf681a66D020601342297493863E78C959E5cb2;
    address public constant UNIVERSAL_ROUTER     = 0x8876789976dEcBfCbBbe364623C63652db8C0904;
    address public constant POOL_MANAGER         = 0x8366a39CC670B4001A1121B8F6A443A643e40951;

    // Governance & Security Multisig (Safe 2-of-3)
    address public constant SAFE_MULTISIG        = 0xAe5183f6b766719F18a3B3Bd01D6bCEfA5BacBE3;

    // Canonical Robinhood Chain Token Addresses (for $0.01-equivalent dust floor initialization)
    address public constant TOKEN_WETH           = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73; // 18 dec
    address public constant TOKEN_NVDA           = 0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC; // 18 dec
    address public constant TOKEN_TSLA           = 0x322F0929c4625eD5bAd873c95208D54E1c003b2d; // 18 dec
    address public constant TOKEN_SPY            = 0x117cc2133c37B721F49dE2A7a74833232B3B4C0C; // 18 dec
    address public constant TOKEN_META           = 0xc0D6457C16Cc70d6790Dd43521C899C87ce02f35; // 18 dec
    address public constant TOKEN_CBBTC          = 0xCEC185eB182c47d1bA1EFc84e6959e18cd620Be4; // 8 dec

    // $0.01-equivalent dust thresholds in native token units (prevents fallback 0.01 whole-token floor)
    uint256 public constant DUST_WETH_0_01_USD   = 3_174_603_174_603;  // ~$0.01 @ $3,150/ETH (18 dec)
    uint256 public constant DUST_NVDA_0_01_USD   = 71_428_571_428_571; // ~$0.01 @ $140/NVDA (18 dec)
    uint256 public constant DUST_TSLA_0_01_USD   = 28_571_428_571_428; // ~$0.01 @ $350/TSLA (18 dec)
    uint256 public constant DUST_SPY_0_01_USD    = 16_666_666_666_666; // ~$0.01 @ $600/SPY (18 dec)
    uint256 public constant DUST_META_0_01_USD   = 16_666_666_666_666; // ~$0.01 @ $600/META (18 dec)
    uint256 public constant DUST_CBBTC_0_01_USD  = 11;                 // ~$0.01 @ $95,000/BTC (8 dec)

    function run() external returns (TapeRouterUnified router) {
        uint256 deployerPrivateKey = 0;
        address deployer = msg.sender;

        try vm.envUint("DEPLOYER_PRIVATE_KEY") returns (uint256 key) {
            deployerPrivateKey = key;
            deployer = vm.addr(key);
        } catch {
            try vm.envUint("PRIVATE_KEY") returns (uint256 key) {
                deployerPrivateKey = key;
                deployer = vm.addr(key);
            } catch {
                deployer = msg.sender;
            }
        }

        address owner = vm.envOr("ROUTER_OWNER", SAFE_MULTISIG);
        address protocolTreasury = vm.envOr("PROTOCOL_TREASURY", SAFE_MULTISIG);
        address quoteSigner = vm.envOr("QUOTE_SIGNER_ADDRESS", 0xcF2d1e8b2747D83f57a3090EA71c61373870dD14);

        console2.log("=== TapeRouterUnified Deployment ===");
        console2.log("Chain ID:          ", block.chainid);
        console2.log("Deployer:          ", deployer);
        console2.log("Target Owner:      ", owner);
        console2.log("Protocol Treasury: ", protocolTreasury);
        console2.log("Quote Signer:      ", quoteSigner);

        if (deployerPrivateKey != 0) {
            vm.startBroadcast(deployerPrivateKey);
        } else {
            vm.startBroadcast();
        }

        // 1. Permissionless router requires zero per-pool or target allowlists
        address[] memory targets = new address[](0);
        bytes4[][] memory selectors = new bytes4[][](0);

        // 2. Deploy TapeRouterUnified (passing chain-specific immutable V3_FACTORY, POOL_MANAGER, WETH)
        address v3Factory = vm.envOr("V3_FACTORY", address(0x1f7d7550B1b028f7571E69A784071F0205FD2EfA));
        address poolManager = vm.envOr("POOL_MANAGER", POOL_MANAGER);
        address weth = vm.envOr("WETH_ADDRESS", TOKEN_WETH);

        router = new TapeRouterUnified(
            deployer,
            protocolTreasury,
            quoteSigner,
            v3Factory,
            poolManager,
            weth,
            targets,
            selectors
        );

        console2.log("TapeRouterUnified deployed at:", address(router));
        console2.log("Compiled runtime bytecode size:", address(router).code.length);
        // Keep executionDriftShareBps at default 10_000 (100% drift sweep above EIP-712 quotedUserOut)
        // so solver-signed quotedUserOut atomically captures 100% of 1.5bp shade + exact 50% of remaining surplus
        require(router.executionDriftShareBps() == 10_000, "Expected default executionDriftShareBps == 10_000");
        console2.log("executionDriftShareBps (100% drift above quotedUserOut):", router.executionDriftShareBps());

        // 3. Configure $0.01-equivalent USD dust thresholds for non-stable tokens
        //    (USDG 6-dec already defaults cleanly to 10_000 units = $0.01)
        router.setMinDriftThreshold(TOKEN_WETH, DUST_WETH_0_01_USD);
        router.setMinDriftThreshold(TOKEN_NVDA, DUST_NVDA_0_01_USD);
        router.setMinDriftThreshold(TOKEN_TSLA, DUST_TSLA_0_01_USD);
        router.setMinDriftThreshold(TOKEN_SPY, DUST_SPY_0_01_USD);
        router.setMinDriftThreshold(TOKEN_META, DUST_META_0_01_USD);
        router.setMinDriftThreshold(TOKEN_CBBTC, DUST_CBBTC_0_01_USD);
        console2.log("Initialized $0.01-equiv minDriftThreshold for WETH, NVDA, TSLA, SPY, META, cbBTC.");

        // 4. Hand over ownership to Safe Multisig via two-step Ownable2Step
        if (owner != deployer) {
            router.transferOwnership(owner);
            console2.log("Ownership handoff initiated to:", owner);
            console2.log("Safe multisig must call acceptOwnership() to finalize.");
        }

        vm.stopBroadcast();
    }
}
