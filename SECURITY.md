# Security Policy & Architecture Invariants

**Protocol**: Tape Finance Unified  
**Chain ID**: 4663 (Robinhood Chain Mainnet)  
**Contract**: `contracts/TapeRouterUnified.sol`  
**License**: MIT  

---

## Active Governance & Protocol Architecture (Robinhood Chain Mainnet - Chain ID 4663)

| Component | Value / Contract Address | Description |
| :--- | :--- | :--- |
| **`TapeRouterUnified` Contract** | `contracts/TapeRouterUnified.sol` | Next-Generation Unified Net-Delta Smart Order Router (`~11.4 kB`) |
| **Governance Multisig** | [`0xAe5183f6b766719F18a3B3Bd01D6bCEfA5BacBE3`](https://robinhoodchain.blockscout.com/address/0xAe5183f6b766719F18a3B3Bd01D6bCEfA5BacBE3) | Safe 2-of-3 Multisig enforcing `Ownable2Step` |
| **Protocol Treasury** | [`0xAe5183f6b766719F18a3B3Bd01D6bCEfA5BacBE3`](https://robinhoodchain.blockscout.com/address/0xAe5183f6b766719F18a3B3Bd01D6bCEfA5BacBE3) | Safe Multisig receiving protocol surplus and drift capture |
| **Uniswap v4 PoolManager** | `0x8366a39CC670B4001A1121B8F6A443A643e40951` | Canonical Robinhood Chain v4 PoolManager (`PoolManager.unlock`) |
| **SwapRouter02** | `0xCaf681a66D020601342297493863E78C959E5cb2` | Canonical Robinhood Chain SwapRouter02 |
| **UniversalRouter** | `0x8876789976dEcBfCbBbe364623C63652db8C0904` | Canonical Robinhood Chain UniversalRouter |
| **Authorized Quote Signer** | `0xcF2d1e8b2747D83f57a3090EA71c61373870dD14` | EIP-712 Quoting Key (supports multi-signer rotation) |

---

## 1. Core On-Chain Security Invariants

Tape Finance `TapeRouterUnified.sol` enforces defense-in-depth security guarantees verified through comprehensive Foundry mainnet fork tests:

### 1.1 `msg.sender == sender` Cryptographic Binding
Signed EIP-712 execution plans are strictly bound to the transaction caller:
```solidity
address sender = address(bytes20(packedPlan[0:20]));
if (msg.sender != sender) revert UnauthorizedSender();
```
- **Front-Running Prevention:** Third-party searchers or malicious actors cannot front-run or hijack an off-chain signed execution plan.
- **Nonce Griefing Protection:** No unauthorized party can submit a user's signed quote to invalidate their nonce sequence or consume gas.

### 1.2 Strict User Slippage Revert Floor (`actualOut >= minUserOut`)
- The router enforces `actualOut >= minUserOut` as the atomic revert condition:
```solidity
if (actualOut < minUserOut) {
    revert InsufficientUserOutput(tokenOut, actualOut, minUserOut);
}
```
- **Elimination of False-Revert Traps:** Unlike legacy routers that falsely reverted on volatile intra-block ticks if `actualOut < minBaselineOut`, `TapeRouterUnified` allows valid split swaps to succeed as long as the user's explicit slippage floor is respected.
- `minBaselineOut` is preserved in the signed plan for off-chain attribution, reporting, and event telemetry.

### 1.3 Hardened `GENERIC_CALL` (`0x04`) Selector Blocklist
For any dynamic instruction opcode (`0x01` through `0x04`), both `approvedTargets[target]` and `approvedSelectors[target][selector]` must be activated by governance. In addition, `_isPermanentlyForbiddenSelector` permanently blocks dangerous token and approval methods:
- `transfer(address,uint256)` (`0xa9059cbb`)
- `transferFrom(address,address,uint256)` (`0x23b872dd`)
- `approve(address,uint256)` (`0x095ea7b3`)
- `increaseAllowance(address,uint256)` (`0x39509351`)
- `permitTransferFrom` (`0x30f28b7a`)
- `transferFrom` (Permit2 single: `0x36c78516`)
- `setApprovalForAll(address,bool)` (`0xa22cb465`)
- `safeTransferFrom(address,address,uint256)` (`0x42842e0e`)
- `safeTransferFrom(address,address,uint256,bytes)` (`0xb88d4fde`)

Attempts to invoke these selectors trigger an immediate `ForbiddenSelector(selector)` revert, preventing downstream reentrancy or wallet drainage.

### 1.4 Multi-Signer Rotation & Emergency Unsigned Fallback
- Replaces legacy single-signer storage with a multi-signer authorization mapping:
```solidity
mapping(address => bool) public isQuoteSigner;
```
- Allows zero-downtime key rotation, canary key management, and instant key revocation via `setQuoteSigner(signer, authorized)`.
- Includes an emergency `unsignedFallbackEnabled` switch (default `false`) controllable only by the Safe multisig to maintain order routing during off-chain infrastructure outages.

### 1.5 Fee-On-Transfer Balance Delta Accounting
When pulling input tokens from the user, the contract measures the actual received balance delta:
```solidity
uint256 balBefore = IERC20(tokenIn).balanceOf(address(this));
IERC20(tokenIn).safeTransferFrom(sender, address(this), amountIn);
uint256 actualAmountIn = IERC20(tokenIn).balanceOf(address(this)) - balBefore;
if (actualAmountIn == 0) revert ZeroAmount();
```
This safely accommodates deflationary, fee-on-transfer, or taxed tokens without leaving stranded debit balances.

### 1.6 Non-Custodial Zero-Balance Invariant
- `TapeRouterUnified.sol` holds **`$0` user funds** between transactions.
- All tokens pulled from the user are transferred within the atomic boundary of `executePlan`:
  - Net output tokens are delivered to the sender.
  - Explicit partner fees (if configured) are transferred directly to `partnerTreasury`.
  - Drift fees (if above dust threshold) are transferred to `protocolTreasury` and `partnerTreasury`.
- Transient storage (EIP-1153) ensures reentrancy slots and active manager references are automatically cleared at transaction completion.

---

## 2. Economic Invariants & Governance Limits

| Parameter | Default Value | Hard Safety Cap | Purpose |
| :--- | :--- | :--- | :--- |
| **`MAX_PARTNER_FEE_BPS`** | N/A | `3000` (3.00% / 300 bps in `1e5`) | Restricts self-serve partner fees to prevent predatory integrator tolls. |
| **`MAX_PARTNER_SURPLUS_SHARE_BPS`** | `0` (0%) | `5000` (50.00% in `1e4`) | Default 100% protocol retention; governance can share up to 50% surplus. |
| **`executionDriftShareBps`** | `10_000` (100%) | `10_000` (100%) | Captures positive post-quote execution drift for protocol & partner sharing. |
| **`getMinDriftThreshold`** | `10,000` (6-dec) / `1e16` (18-dec) | Per-token configurable | Waives fee transfers on sub-$0.01 drift, saving ~29,000 gas. |
| **Governance Access** | Safe 2-of-3 Multisig | `Ownable2Step` | Mandatory two-step ownership handover prevents accidental loss of control. |

---

## 3. Vulnerability Reporting & Bug Bounty (Safe Harbor)

Tape Finance maintains a formal Safe Harbor policy for security researchers and auditors.

### 3.1 Disclosure Contacts
- **Security Email**: `security@tape.finance`
- **GitHub Security Advisories**: [Open Private Advisory](https://github.com/dd5-code/TapeFinance/security/advisories)
- **Emergency Escalation**: Safe Multisig Signers via Telegram `@tapefinancesecurity`
- **SLA**: Initial response within **4 hours**; remediation plan within **24 hours**.

### 3.2 Safe Harbor Guarantees
We commit to not pursuing legal action against security researchers who:
1. Make a good faith effort to avoid service disruption, privacy violations, or destruction of on-chain state.
2. Provide reasonable time for remediation prior to public disclosure.
3. Do not exploit vulnerabilities for unauthorized financial gain.
