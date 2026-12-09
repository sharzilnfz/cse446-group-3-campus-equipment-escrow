import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const assetsDir = path.join(rootDir, "demo-assets");

const rpcUrl = process.env.ANVIL_RPC_URL || "http://127.0.0.1:8545";
const serverUrl = process.env.FRONTEND_URL || "http://127.0.0.1:5173";
const pinataJwt = process.env.PINATA_JWT && process.env.PINATA_JWT !== "your_pinata_jwt_here"
  ? process.env.PINATA_JWT
  : "";

const configSrc = fs.readFileSync(path.join(rootDir, "frontend", "contractConfig.js"), "utf8");
const configJson = configSrc.replace(/^[\s\S]*?window\.ESCROW_CONFIG\s*=\s*/, "").replace(/;\s*$/, "");
const config = JSON.parse(configJson);

const OWNER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const BORROWER_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";

async function pinFile(filename) {
  const filePath = path.join(assetsDir, filename);
  const bytes = fs.readFileSync(filePath);

  if (pinataJwt) {
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: "image/png" }), filename);
    const res = await fetch("https://api.pinata.cloud/pinning/pinFileToIPFS", {
      method: "POST",
      headers: { Authorization: `Bearer ${pinataJwt}` },
      body: form,
    });
    if (!res.ok) throw new Error(`Pinata pinFile failed for ${filename} (HTTP ${res.status})`);
    return (await res.json()).IpfsHash;
  }

  const res = await fetch(`${serverUrl}/api/local-ipfs/pin-file`, {
    method: "POST",
    headers: { "X-File-Type": "image/png" },
    body: bytes,
  });
  if (!res.ok) throw new Error(`Local pin-file failed for ${filename} (HTTP ${res.status})`);
  return (await res.json()).IpfsHash;
}

async function pinJson(payload) {
  if (pinataJwt) {
    const res = await fetch("https://api.pinata.cloud/pinning/pinJSONToIPFS", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pinataJwt}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ pinataContent: payload }),
    });
    if (!res.ok) throw new Error(`Pinata pinJSON failed (HTTP ${res.status})`);
    return (await res.json()).IpfsHash;
  }

  const res = await fetch(`${serverUrl}/api/local-ipfs/pin-json`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Local pin-json failed (HTTP ${res.status})`);
  return (await res.json()).IpfsHash;
}

const DEMO_LISTINGS = [
  {
    file: "cinema-camera-before.png",
    rentalFee: "0.02",
    deposit: "0.08",
    title: "Mirrorless Cinema Camera Kit",
    category: "Cinema & Photo",
    description: "Full-frame mirrorless body paired with a fast 35mm prime lens, matte hood, dual batteries, and foam hard case.",
    conditionNotes: "Sensor clean, front element scratch-free, lens cap and rear cap seated in hard case.",
  },
  {
    file: "projector-4k.png",
    rentalFee: "0.035",
    deposit: "0.10",
    title: "4K Laser Portable Projector",
    category: "Presentation & AV",
    description: "Anodized aluminum 4K laser projector with auto-keystone calibration, HDMI 2.1 input, and braided USB-C power cable.",
    conditionNotes: "Optics spotless, zero housing marks, remote and travel sleeve included.",
  },
  {
    file: "wireless-mic-kit.png",
    rentalFee: "0.015",
    deposit: "0.05",
    title: "Dual Wireless Lapel Mic System",
    category: "Studio Audio",
    description: "Two compact clip-on transmitters and camera-mount receiver inside a machined charging case with windscreens.",
    conditionNotes: "All three capsules tested at 100% charge, charging case hinge tight.",
  },
  {
    file: "carbon-tripod.png",
    rentalFee: "0.01",
    deposit: "0.04",
    title: "Carbon Fiber Fluid-Head Tripod",
    category: "Camera Support",
    description: "Lightweight woven carbon-fiber legs with CNC-machined fluid pan/tilt head and quick-release plate.",
    conditionNotes: "Leg locks smooth, bubble level intact, quick-release plate mounted.",
  },
];

async function main() {
  const provider = new ethers.JsonRpcProvider(rpcUrl, config.chainId, {
    staticNetwork: true,
    cacheTimeout: -1,
  });
  const owner = new ethers.Wallet(OWNER_KEY, provider);
  const borrower = new ethers.Wallet(BORROWER_KEY, provider);

  const cOwner = new ethers.Contract(config.contractAddress, config.abi, owner);
  const cBorrower = new ethers.Contract(config.contractAddress, config.abi, borrower);

  console.log(`Seeding demo catalog via ${pinataJwt ? "Pinata IPFS" : `Local Dev IPFS (${serverUrl})`}...`);

  const ownerProfile = await cOwner.getUser(owner.address);
  if (!ownerProfile.registered) {
    const ownerAvatarCid = await pinFile("avatar-media-club.png");
    await (await cOwner.registerUser("Media Lab", ownerAvatarCid)).wait();
    console.log(`Registered Owner (Media Lab): ${owner.address} -> ${ownerAvatarCid}`);
  }

  const borrowerProfile = await cBorrower.getUser(borrower.address);
  if (!borrowerProfile.registered) {
    const borrowerAvatarCid = await pinFile("avatar-film-society.png");
    await (await cBorrower.registerUser("Campus Film Society", borrowerAvatarCid)).wait();
    console.log(`Registered Borrower (Campus Film Society): ${borrower.address} -> ${borrowerAvatarCid}`);
  }

  const existingCount = Number(await cOwner.listingCount());
  if (existingCount > 0) {
    console.log(`Contract already has ${existingCount} listings; skipping duplicate seed.`);
    return;
  }

  for (const item of DEMO_LISTINGS) {
    const imageCID = await pinFile(item.file);
    const detailsCID = await pinJson({
      title: item.title,
      category: item.category,
      description: item.description,
      conditionNotes: item.conditionNotes,
      imageCID,
    });
    await (
      await cOwner.createListing(
        ethers.parseEther(item.rentalFee),
        ethers.parseEther(item.deposit),
        detailsCID
      )
    ).wait();
    console.log(`Listed "${item.title}" (${item.rentalFee} + ${item.deposit} ETH) -> ${detailsCID}`);
  }

  console.log("Demo catalog seeded cleanly.");
}

main().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
