# Campus Equipment Rental Escrow

Decentralized equipment rental and escrow platform built with Solidity `^0.8.20`, Foundry (`forge` + `anvil`), Ethers.js v6, MetaMask, and Pinata IPFS.

## Group members and contributions

Group 3 built the project together. The table lists each member's primary commits, contribution summary, and demo lead.

| Full name | Student ID | Individual contribution | Commits | Course demo lead |
|---|---|---|---|---|
| Fahim Abrar | `23201585` | Built the Pinata IPFS upload pipeline and the local-development storage endpoints, implemented the rental dashboard layout and styles, and seeded the demo equipment catalog. | [4 commits](https://github.com/sharzilnfz/cse446-group-3-campus-equipment-escrow/commits/team-work?author=FahimAbrar-12) | [Frontend and Pinata uploads](https://github.com/sharzilnfz/cse446-group-3-campus-equipment-escrow/issues/2) |
| Saleh Nadim Khan | `22299316` | Configured Ethers.js v6 and the contract ABI, wired MetaMask account and network handling with transactions, added live event synchronization, and wrote the on-chain settlement verifier. | [4 commits](https://github.com/sharzilnfz/cse446-group-3-campus-equipment-escrow/commits/team-work?author=NadimKhan07) | [MetaMask and live event synchronization](https://github.com/sharzilnfz/cse446-group-3-campus-equipment-escrow/issues/3) |
| Sharzil Nafis Hossain | `24101475` | Implemented the Solidity escrow contract and Foundry test suite, added the deployment script and ABI export, and wrote the setup, demo, and verification documentation. | [5 commits](https://github.com/sharzilnfz/cse446-group-3-campus-equipment-escrow/commits/team-work?author=sharzilnfz) | [Solidity, deployment, and settlement](https://github.com/sharzilnfz/cse446-group-3-campus-equipment-escrow/issues/1) |

## Architecture

- **On-Chain Settlement (`src/CampusEquipmentEscrow.sol`)**: Single source of truth for user registration, listings, isolated escrow bookings, strict deadline and exact-payment guards, 2% protocol fee calculation, dispute arbitration, and pull-payment withdrawals (`withdrawableBalances` + `claimFunds()`).
- **Off-Chain Storage (`frontend/ipfsHelper.js`)**: Two-step Pinata IPFS pipeline (`pinFileToIPFS` + `pinJSONToIPFS`) pins avatars, equipment photos/metadata, return proofs, and dispute evidence off-chain so only Content Identifiers (CIDs) are stored on-chain. Includes an optional Local Dev IPFS toggle served by `server.mjs` for offline testing without a Pinata key.
- **Gas-Optimized Reads & Live Sync (`frontend/app.js`)**: Fetches listings and bookings through read-only `view` getters and executes availability filtering and rental fee sorting client-side (0 gas). Subscribes to contract events over Anvil WebSocket (`ws://127.0.0.1:8545`) so two browser windows stay synchronized without manual reloads.

## Prerequisites

- [Foundry](https://book.getfoundry.sh/) (`forge`, `anvil`, `cast`)
- Node.js 22.9+ and `pnpm`. The package scripts use [Node's optional environment file flag](https://nodejs.org/api/cli.html#--env-file-if-existsfile).
- MetaMask browser extension
- A [Pinata](https://app.pinata.cloud/) API JWT (optional for local offline dev mode; required for live Pinata IPFS pinning)

## Quick Start

### 1. Install dependencies & run smart contract tests

```bash
pnpm install --frozen-lockfile
forge test -vv --gas-report
```

### 2. Start local Anvil node (Terminal 1)

```bash
anvil --host 127.0.0.1 --port 8545 --chain-id 31337
```

Keep this terminal open. Note the default funded test accounts printed by Anvil:
- **Account #0 (`0xf39F...2266`)**: Coordinator / Admin (contract deployer)
- **Account #1 (`0x7099...79C8`)**: Owner test wallet
- **Account #2 (`0x3C44...93BC`)**: Borrower test wallet

### 3. Deploy the smart contract & sync frontend ABI/address (Terminal 2)

```bash
pnpm run deploy:local
```

The deploy script writes the deployed address and ABI to `frontend/contractConfig.js`. It invokes the following Forge command with `DEPLOYER_PRIVATE_KEY` set to Anvil test account #0 by default.

```bash
forge script script/Deploy.s.sol:DeployCampusEquipmentEscrow \
  --rpc-url http://127.0.0.1:8545 --private-key "$DEPLOYER_PRIVATE_KEY" --broadcast
```

### 4. Start the frontend server (Terminal 2)

```bash
pnpm run serve
```

Open `http://127.0.0.1:5173` in your browser.

### 5. Optional: Seed studio demo gear & avatars

Ready-to-upload Apple-style studio equipment photos (`cinema-camera-before.png`, `cinema-camera-return.png`, `cinema-camera-dispute.png`, `projector-4k.png`, `wireless-mic-kit.png`, `carbon-tripod.png`, and club emblems) live in `demo-assets/`. To populate the local Anvil instance with 2 registered clubs and 4 listings automatically:

```bash
pnpm run seed:demo
```

## MetaMask Local Network Setup

1. Open MetaMask and click **Add network** -> **Add a network manually**.
2. Enter:
   - **Network Name**: `Anvil Local`
   - **RPC URL**: `http://127.0.0.1:8545`
   - **Chain ID**: `31337`
   - **Currency Symbol**: `ETH`
3. Import at least 3 Anvil private keys (Account #0 as Coordinator, Account #1 as Owner, Account #2 as Borrower).
4. For the side-by-side live event sync demo, open `http://127.0.0.1:5173` in two browser profiles connected to different MetaMask accounts (for example, Owner in Profile 1 and Borrower in Profile 2).

## Pinata IPFS & Environment Setup

Copy `.env.example` to `.env` if overriding RPC or deployment defaults (never commit `.env` or real Pinata secrets):

```bash
cp .env.example .env
```

In the web app:
1. Click **Storage · Local dev** (or **Storage · Pinata**) in the top bar.
2. Select **Pinata**, paste your Pinata JWT, and save. Repeat this in each tab that will upload files. The JWT stays in that tab's `sessionStorage`.
3. For offline testing without a Pinata account, select **Local development** to store content-addressed files in `.local-ipfs/` via `server.mjs`.

## Presentation run-through

Use a fresh deployment for the automated check. It verifies that an underpayment and a coordinator registration revert. It also checks settlement balances and listens for contract events.

```bash
node scripts/verify-onchain-live.mjs
```

On a fresh local deployment, all 15 Foundry tests passed and the verifier observed 19 WebSocket events. A seeded listing's on-chain CID resolved to its metadata and original photo using Local development storage.

Deploy again for the browser demo. Use separate MetaMask profiles for the owner and borrower and switch to the coordinator when resolving the dispute.

1. Register the owner and borrower. With **Pinata** selected, list an item with a photo, a `0.02 ETH` rental fee, and a `0.08 ETH` deposit. Read the listing's `ipfsDetailsCID` and load its JSON and the referenced photo through the configured gateway.
2. In the borrower profile, watch the listing appear without a reload. Create a second listing with a different fee and try sorting by rental fee. Book the first item for `0.10 ETH` and confirm that **Available** hides it. Confirm pickup, report a return with a photo, and watch the owner profile update.
3. Approve the return. Check the coordinator, owner, and borrower balances for `0.0004 ETH`, `0.0196 ETH`, and `0.08 ETH`. Use **Claim Funds** from each wallet and check that its withdrawable balance goes to zero.
4. Book the same listing again, confirm pickup, and report the return. Open a dispute with a Pinata evidence photo. Resolve it as coordinator with `0.03 ETH` of the deposit awarded to the owner. Check the three withdrawable balances for `0.0004 ETH`, `0.0496 ETH`, and `0.05 ETH`. Check that the listing is available again.

## Testing Deadline Expiry & Non-Return Disputes Locally

Anvil lets you fast-forward `block.timestamp` during demos without waiting:

```bash
cast rpc evm_increaseTime 600 --rpc-url http://127.0.0.1:8545
cast rpc evm_mine --rpc-url http://127.0.0.1:8545
```

## Contract Verification Summary

- Exact payment enforcement (`msg.value == rentalFee + deposit`)
- Coordinator role isolation (cannot register, list, or book)
- 2% protocol fee math verified against the spec reference example (`0.02 ETH` rent + `0.08 ETH` deposit -> `0.0004 ETH` Coordinator, `0.0196 ETH` Owner, `0.08 ETH` Borrower)
- Non-return dispute enforces `ownerDepositAward == deposit` and keeps the listing `Unavailable`
- Pull-payment `claimFunds()` follows Checks-Effects-Interactions and passes reentrancy attack testing
