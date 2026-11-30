# Tape Finance: Unified Smart Order Router on Robinhood Chain

Production Smart Order Router and low-latency Solver engine exclusively engineered for **Robinhood Chain (Chain ID `4663`)**.

[![Website](https://img.shields.io/badge/Website-tapefinance.io-00E5FF?style=flat-square&logo=googlechrome&logoColor=white)](https://tapefinance.io)
[![X](https://img.shields.io/badge/X-@tapefinancerwa-black?style=flat-square&logo=x&logoColor=white)](https://x.com/tapefinancerwa)
[![Contact](https://img.shields.io/badge/Contact-hello@tapefinance.io-blueviolet?style=flat-square&logo=mail.ru&logoColor=white)](mailto:hello@tapefinance.io)
[![Safe Multisig](https://img.shields.io/badge/Safe-2--of--3_Governance-blue?style=flat-square)](https://robinhoodchain.blockscout.com/address/0xAe5183f6b766719F18a3B3Bd01D6bCEfA5BacBE3)
[![Robinhood Chain](https://img.shields.io/badge/Robinhood_Chain-Chain_ID_4663-FF0055?style=flat-square)](https://robinhoodchain.blockscout.com)

---

## 🏛️ Architecture Overview

Tape Finance collapses single-hop swaps, multi-pool splits, multi-hop cross-stock triangles, and multi-asset portfolio rebalancing into a single zero-memory, assembly-parsed entrypoint:

```solidity
function executePlan(bytes calldata packedPlan, bytes calldata signature)
    external
    returns (uint256[] memory netUserOuts, uint256[] memory totalFees);
```

### Core Architecture Pillars

1. **Zero-Memory Calldata Slicing (`~11.4 kB` Runtime Bytecode)**:
   - Uses low-level `calldataload` offset indexing to verify EIP-712 typed data hashes directly from `packedPlan` without allocating memory arrays (`InputLeg[]`, `OutputLeg[]`, `RouteStep[]`).
   - Fits comfortably in `11,394 bytes` (only **46.3%** of the 24,576-byte EIP-170 limit), avoiding diamond proxy / delegatecall overhead.
   - Enforces exact calldata length reconciliation (`cursor == packedPlan.length - sigLen`) to revert malformed or padded payloads immediately.

2. **Native EIP-1153 Transient Storage Locks**:
   - Uses opcode `tstore`/`tload` for reentrancy locks and execution context, automatically wiping state at transaction completion with zero gas storage refund friction.

3. **Uniswap v4 Direct Flash Accounting (`PoolManager.unlock`)**:
   - Integrates directly with Robinhood Chain's Uniswap v4 `PoolManager` (`0x8366a39CC670B4001A1121B8F6A443A643e40951`).
   - Settles net output deltas without intermediate token transfers, avoiding toll-booth hooks and redundant wrapping.

4. **Zero-Custody Pipeline Handoff for Multi-Hop Triangles**:
   - Eliminates intermediate router custody during cross-stock triangle trades (e.g., `NVDA -> USDG -> TSLA`). Intermediate leg outputs are routed directly to the recipient venue.

5. **Self-Serve Permissionless Integrator Fees & Configurable Rev-Share Tiers**:
   - **Permissionless Integrator Fees**: Frontends can attach `partnerTreasury` and `partnerFeeBps` (up to `300 bps` / 3.00% via `1e5` precision) permissionlessly. 100% of explicit partner fees route directly to `partnerTreasury`.
   - **Default 100% Protocol Surplus Retention**: Tape Finance retains 100% of quote-time split surplus and positive execution drift by default (`partnerSurplusShareBps == 0`).
   - **Governance Rev-Share Tiers**: The Safe multisig can configure partner surplus rev-share up to `50%` (`MAX_PARTNER_SURPLUS_SHARE_BPS = 5000` via `1e4` precision) via `setPartnerSurplusShare(partner, shareBps)`.
   - **Per-Output Dust Guard**: Scales dust thresholds dynamically (e.g. `10,000 units` for 6-dec `USDG`, `1e16 units` for 18-dec tokens) so sub-$0.01 positive drifts waive ERC-20 transfers, saving ~29,000 gas.

---

## ⚡ Empirical Gas Benchmarks (Robinhood Chain Fork)

All benchmarks verified on Robinhood Chain Mainnet fork (`Chain ID 4663`) across production pairs (`USDG`, `NVDA`, `TSLA`, `SPY`):

| Swap Pattern | TapeRouter Unified Gas | Legacy v2.6 Gas | Gas Saved | Improvement |
| :--- | :--- | :--- | :--- | :--- |
| **1-Hop Direct Swap** | **138,982** | 319,599 | **-180,617** | **56.5% Cheaper** |
| **2-Pool Split Swap** | **161,175** | 496,723 | **-335,548** | **67.6% Cheaper** |
| **2-Hop Triangle Handoff** | **168,415** | 322,932 | **-154,517** | **47.8% Cheaper** |
| **3-Asset Basket Rebalance** | **227,573** | 1,899,620 | **-1,672,047** | **88.0% Cheaper** |

- **Revert Rate:** `0.00%` across all verified baseline and volatile tick scenarios.
- **Downtick Protection:** Zero protocol fee charged on downticks within user slippage tolerance (`netUserOut = actualOut`).

---

## 🚀 Low-Latency Solver & API (`packages/solver`)

The Tape Finance Solver provides sub-second indexing and algorithmic order routing across all Uniswap v3 and v4 pools on Robinhood Chain.

### Capabilities
- **Sub-Second WebSocket Indexing (<200ms):** Subscribes via Blockmachine Pro WebSocket to `PoolCreated` (Uniswap v3 Factory `0x1f7d7550b1b028f7571e69a784071f0205fd2efa`) and `Initialize` (Uniswap v4 `PoolManager` `0x8366a39cc670b4001a1121b8f6a443a643e40951`), making newly launched or graduated pools routable in `<200ms`.
- **<50ms Quote SLA:** High-throughput convex split optimizer evaluates single-venue, multi-pool split, and intermediate bridge hops concurrently.
- **Honeypot & Asymmetric Hook Guard:** Asynchronous round-trip `eth_call` safety check (`Bridge -> NewToken -> Bridge`) automatically flags sell-tax honeypots and predatory `afterSwapReturnsDelta` hooks without blocking legitimate dynamic fee hooks (up to 300 bps).
- **REST Endpoints (OpenAPI 3.1: `https://tape-finance-solver.fly.dev/openapi.json`):**
  - `GET /v1/health`: System status, current block, ETH oracle, and verified EIP-712 quote signer status.
  - `GET /v1/tokens`: Token registry returning `core` (blue-chip RWA equities & bridge tokens) and `ecosystem` (permissionlessly discovered tokens).
  - `GET /v1/quote` & `POST /v1/quote`: Real-time convex split quote with EIP-712 attestation and optional bilateral fee-split (`partnerFeeBps` + `feeRecipient` / `partnerTreasury`).
  - `POST /v1/swap`: Meta-aggregator transaction builder returning complete `TapeRouterUnified.executePlan` calldata.
  - `POST /v1/basket/quote` & `POST /v1/basket/swap`: Atomic multi-asset portfolio rebalancing calldata.

### Verified Contracts (Robinhood Chain Mainnet — Chain ID `4663`)

| Component | Address | Verification |
| :--- | :--- | :--- |
| **`TapeRouterUnified` v2.7** | [`0xF166a96D948b3DaD962B3678b4aA821713364Ee5`](https://robinhoodchain.blockscout.com/address/0xF166a96D948b3DaD962B3678b4aA821713364Ee5) | Verified on Blockscout & Sourcify |
| **Safe 2-of-3 Governance / Treasury** | [`0xAe5183f6b766719F18a3B3Bd01D6bCEfA5BacBE3`](https://robinhoodchain.blockscout.com/address/0xAe5183f6b766719F18a3B3Bd01D6bCEfA5BacBE3) | `Ownable2Step` Owner |
| **Authorized EIP-712 Quote Signer** | [`0xd96C7B757cC2db9324151ac7e5F81119a84A0B2a`](https://robinhoodchain.blockscout.com/address/0xd96C7B757cC2db9324151ac7e5F81119a84A0B2a) | Active on-chain `isQuoteSigner` |

### Live Aggregator API Quickstart (`curl`)

```bash
# 1. Health & on-chain signer verification
curl -s https://tape-finance-solver.fly.dev/v1/health | jq .

# 2. Supported RWA equity & bridge tokens
curl -s https://tape-finance-solver.fly.dev/v1/tokens | jq '{core: (.core | length), ecosystem: (.ecosystem | length)}'

# 3. Live EIP-712 attested quote with bilateral partner fee-split (USDG -> NVDA, 10 bps partner fee)
curl -s "https://tape-finance-solver.fly.dev/v1/quote?fromToken=USDG&toToken=NVDA&fromAmount=100000000&slippageBps=50&partnerFeeBps=10&feeRecipient=0xYOUR_PARTNER_TREASURY" | jq .

# 4. Build executable TapeRouterUnified.executePlan calldata (POST /v1/swap)
curl -s -X POST https://tape-finance-solver.fly.dev/v1/swap \
  -H "Content-Type: application/json" \
  -d '{
    "fromToken": "USDG",
    "toToken": "NVDA",
    "fromAmount": "100000000",
    "slippageBps": 50,
    "caller": "0xYOUR_CALLER_ADDRESS",
    "recipient": "0xYOUR_RECIPIENT_ADDRESS",
    "partnerFeeBps": 10,
    "feeRecipient": "0xYOUR_PARTNER_TREASURY"
  }' | jq .
```

---

## 🔒 Security Hardening

`TapeRouterUnified.sol` enforces five hardened invariants verified via formal Foundry fork tests:

1. **`msg.sender == sender` Binding**:
   - Reverts immediately with `UnauthorizedSender()` if caller is not the plan's authorized sender, preventing plan front-running or nonce griefing.

2. **Strict `actualOut >= minUserOut` Revert Floor**:
   - Eliminates false-revert traps on volatile ticks. The transaction succeeds as long as user slippage is respected, while `minBaselineOut` is tracked off-chain for attribution.

3. **Hardened `GENERIC_CALL` Selector Blocklist**:
   - Prohibits dangerous ERC-20 and Permit2 selectors from arbitrary calls:
     - `transfer(address,uint256)` (`0xa9059cbb`)
     - `transferFrom(address,address,uint256)` (`0x23b872dd`)
     - `approve(address,uint256)` (`0x095ea7b3`)
     - `increaseAllowance(address,uint256)` (`0x39509351`)
     - `permitTransferFrom` (`0x30f28b7a`)
     - `transferFrom` (Permit2 single: `0x36c78516`)
     - `setApprovalForAll(address,bool)` (`0xa22cb465`)
     - `safeTransferFrom` (`0x42842e0e`, `0xb88d4fde`)

4. **Multi-Signer Rotation & Emergency Fallback**:
   - Replaces single signer with `isQuoteSigner[signer]` mapping for seamless off-chain signer key rotation.
   - Includes governance-controlled `unsignedFallbackEnabled` flag for emergency operations.

5. **Fee-on-Transfer Balance Delta Accounting**:
   - Input token intake measures `balanceAfter - balanceBefore` rather than trusting passed parameters, safely handling deflationary or tax tokens.

---

## 🛠️ Repository Structure

```
TapeFinance/
├── contracts/
│   ├── TapeRouterUnified.sol             # Core unified router (Cancun / EIP-1153)
│   └── interfaces/
│       └── ITapeRouterUnified.sol        # Unified router interface & error definitions
├── script/
│   └── DeployTapeRouterUnified.s.sol     # Robinhood Chain mainnet deployment script
├── test/
│   └── TapeRouterUnifiedFork.t.sol       # 19 Foundry mainnet fork tests & gas benchmarks
├── packages/
│   └── solver/                           # Sub-second TypeScript quoter & API server
│       ├── src/
│       │   ├── poolDiscovery.ts          # Permissionless Multicall3 & WebSocket indexer
│       │   ├── triangleRouter.ts         # Multi-hop cross-stock router
│       │   ├── portfolioEngine.ts        # Net-delta basket rebalance engine
│       │   ├── server.ts                 # High-performance Fastify/Node HTTP server
│       │   └── encoder.ts                # Zero-memory calldata packer
│       └── test/                         # 46 comprehensive unit and integration tests
├── scripts/
│   └── blockmachine-replay/              # 24h on-chain replay and profitability auditor
├── research/
│   ├── taperouter-unified-spec.md        # SPEC-TR-UNIFIED-4663 specification
│   └── benchmarks/                       # Historical competitor analysis & gas audit
└── SECURITY.md                           # Protocol security invariants & disclosure policy
```

---

## 💻 Quickstart & Verification

### Prerequisites
- Node.js `>= 20.0.0`
- `pnpm >= 9.0.0`
- Foundry (`forge` & `cast`)

### Installation
```bash
# Install dependencies
pnpm install

# Build smart contracts via IR
forge build --via-ir
```

### Run Foundry Fork Tests
```bash
# Run all 19 tests against Robinhood Chain mainnet fork
forge test --match-contract TapeRouterUnifiedForkTest -vvv
```

### Run Solver Tests
```bash
# Run all 46 TypeScript solver test suites
pnpm --filter @tapefinance/solver test
```

### Start Local Solver API
```bash
# Copy and configure environment variables
cp .env.example .env

# Start solver daemon
pnpm --filter @tapefinance/solver start
```

---

## 🚀 Mainnet Deployment (Chain ID 4663)

Deploy `TapeRouterUnified` to Robinhood Chain Mainnet:

```bash
forge script script/DeployTapeRouterUnified.s.sol:DeployTapeRouterUnified \
  --rpc-url $BLOCKMACHINE_RPC_URL \
  --broadcast \
  --verify \
  --verifier blockscout \
  --verifier-url https://robinhoodchain.blockscout.com/api/
```

Ownership is automatically handed over to the Safe 2-of-3 multisig (`0xAe5183f6b766719F18a3B3Bd01D6bCEfA5BacBE3`) via `Ownable2Step`.

---

## 📄 License
MIT License. Copyright (c) 2026 Tape Finance.
