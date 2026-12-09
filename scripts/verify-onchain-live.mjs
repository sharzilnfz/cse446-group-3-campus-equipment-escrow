import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const rpcUrl = process.env.ANVIL_RPC_URL || "http://127.0.0.1:8545";
const wsUrl = process.env.ANVIL_WS_URL || "ws://127.0.0.1:8545";

const configSrc = fs.readFileSync(path.join(rootDir, "frontend", "contractConfig.js"), "utf8");
const configJson = configSrc.replace(/^[\s\S]*?window\.ESCROW_CONFIG\s*=\s*/, "").replace(/;\s*$/, "");
const config = JSON.parse(configJson);

const ANVIL_KEYS = {
  coordinator: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  owner: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  borrower: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
};

async function main() {
  const provider = new ethers.JsonRpcProvider(rpcUrl, undefined, {
    staticNetwork: true,
    cacheTimeout: -1,
  });
  const wsProvider = new ethers.WebSocketProvider(wsUrl);

  const coord = new ethers.Wallet(ANVIL_KEYS.coordinator, provider);
  const owner = new ethers.Wallet(ANVIL_KEYS.owner, provider);
  const borrower = new ethers.Wallet(ANVIL_KEYS.borrower, provider);

  const wsContract = new ethers.Contract(config.contractAddress, config.abi, wsProvider);
  const cCoord = new ethers.Contract(config.contractAddress, config.abi, coord);
  const cOwner = new ethers.Contract(config.contractAddress, config.abi, owner);
  const cBorrower = new ethers.Contract(config.contractAddress, config.abi, borrower);

  const receivedEvents = [];
  const track = (name) => wsContract.on(name, () => receivedEvents.push(name));
  [
    "UserRegistered",
    "ListingCreated",
    "BookingCreated",
    "PickupConfirmed",
    "ReturnReported",
    "ReturnApproved",
    "DisputeOpened",
    "DisputeResolved",
    "FundsClaimed",
  ].forEach(track);

  // 1. Verify coordinator role isolation
  assert.equal(await cCoord.getRole(coord.address), "COORDINATOR");
  await assert.rejects(
    async () => (await cCoord.registerUser("Admin", "QmAdmin")).wait(),
    "Coordinator must not register"
  );

  // 2. Register Owner & Borrower
  await (await cOwner.registerUser("BRACU Photo Club", "QmOwnerAvatar")).wait();
  await (await cBorrower.registerUser("Film Society", "QmBorrowerAvatar")).wait();
  assert.equal(await cOwner.getRole(owner.address), "REGISTERED");

  // 3. Create listing (0.02 ETH rent + 0.08 ETH deposit = 0.10 ETH)
  const rent = ethers.parseEther("0.02");
  const deposit = ethers.parseEther("0.08");
  const total = rent + deposit;

  await (await cOwner.createListing(rent, deposit, "QmSonyA7Details")).wait();
  const listings = await cOwner.getAllListings();
  assert.equal(listings.length, 1);

  const now = (await provider.getBlock("latest")).timestamp;

  // 4. Reject wrong exact payment
  await assert.rejects(
    async () =>
      (await cBorrower.bookEquipment(1, now + 300, now + 1800, { value: total - 1n })).wait(),
    "Underpayment must revert"
  );

  // 5. Normal flow + reference 2% math + pull-payment claims
  await (await cBorrower.bookEquipment(1, now + 300, now + 1800, { value: total })).wait();
  await (await cBorrower.confirmPickup(1)).wait();
  await (await cBorrower.reportReturn(1, "QmReturnProof1")).wait();
  await (await cOwner.approveReturn(1)).wait();

  assert.equal(await cCoord.withdrawableBalances(coord.address), ethers.parseEther("0.0004"));
  assert.equal(await cOwner.withdrawableBalances(owner.address), ethers.parseEther("0.0196"));
  assert.equal(await cBorrower.withdrawableBalances(borrower.address), ethers.parseEther("0.08"));

  await (await cCoord.claimFunds()).wait();
  await (await cOwner.claimFunds()).wait();
  await (await cBorrower.claimFunds()).wait();

  assert.equal(await cCoord.withdrawableBalances(coord.address), 0n);
  assert.equal(await cOwner.withdrawableBalances(owner.address), 0n);
  assert.equal(await cBorrower.withdrawableBalances(borrower.address), 0n);

  // 6. Post-return partial deposit dispute
  const now2 = (await provider.getBlock("latest")).timestamp;
  await (await cBorrower.bookEquipment(1, now2 + 300, now2 + 1800, { value: total })).wait();
  await (await cBorrower.confirmPickup(2)).wait();
  await (await cBorrower.reportReturn(2, "QmReturnProof2")).wait();
  await (await cOwner.openDispute(2, "QmScratchEvidence")).wait();
  await (await cCoord.resolveDispute(2, ethers.parseEther("0.03"))).wait();

  assert.equal(await cCoord.withdrawableBalances(coord.address), ethers.parseEther("0.0004"));
  assert.equal(await cOwner.withdrawableBalances(owner.address), ethers.parseEther("0.0496"));
  assert.equal(await cBorrower.withdrawableBalances(borrower.address), ethers.parseEther("0.05"));
  assert.equal((await cOwner.getListing(1)).status, 0n, "Post-return dispute restores listing");

  // 7. Non-return dispute locks full deposit and keeps listing Unavailable
  const now3 = (await provider.getBlock("latest")).timestamp;
  await (await cBorrower.bookEquipment(1, now3 + 60, now3 + 120, { value: total })).wait();
  await (await cBorrower.confirmPickup(3)).wait();
  await provider.send("evm_increaseTime", [200]);
  await provider.send("evm_mine", []);

  await (await cOwner.openDispute(3, "QmNeverReturned")).wait();
  await assert.rejects(
    async () => (await cCoord.resolveDispute(3, ethers.parseEther("0.05"))).wait(),
    "Non-return partial award must revert"
  );
  await (await cCoord.resolveDispute(3, deposit)).wait();
  assert.equal((await cOwner.getListing(1)).status, 1n, "Non-return keeps listing Unavailable");

  // Allow WS events to flush
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(receivedEvents.includes("ListingCreated"), "WS received ListingCreated");
  assert.ok(receivedEvents.includes("ReturnApproved"), "WS received ReturnApproved");
  assert.ok(receivedEvents.includes("DisputeResolved"), "WS received DisputeResolved");
  assert.ok(receivedEvents.includes("FundsClaimed"), "WS received FundsClaimed");

  await wsProvider.destroy();
  console.log(`Live Anvil + WebSocket integration check PASSED (${receivedEvents.length} WS events observed).`);
}

main().catch((err) => {
  console.error("Live verification FAILED:", err);
  process.exit(1);
});
