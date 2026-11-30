// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {TapeRouterUnified} from "./TapeRouterUnified.sol";

/**
 * @title TapeRouterUnifiedV2_5
 * @notice 100% Permissionless, Decentralized Execution Router for Robinhood Chain (Chain ID 4663).
 *         Drop-in alias and extension of TapeRouterUnified with single-lock multi-hop v4 flash chaining.
 */
contract TapeRouterUnifiedV2_5 is TapeRouterUnified {
    constructor(
        address initialOwner,
        address initialProtocolTreasury,
        address initialQuoteSigner,
        address[] memory initialTargets,
        bytes4[][] memory initialSelectors
    ) TapeRouterUnified(
        initialOwner,
        initialProtocolTreasury,
        initialQuoteSigner,
        address(0),
        address(0),
        address(0),
        initialTargets,
        initialSelectors
    ) {}
}
