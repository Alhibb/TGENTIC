// Deploys the FULL TGENTIC stack to Base MAINNET (8453) — roadmap Step 10.4:
//   npx hardhat run scripts/deploy-base-mainnet.js --network baseMainnet
//
// Four contracts, the same shape as the 4663 private line:
//   Receipts (public state layer) + Policy (2-of-3) + PrivateReceipts +
//   private Policy — all wired write-once, both directions, verified on chain
//   before the deployment record is written.
//
// Payment asset: USDC 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 — native
// EIP-3009 on Base, so transferWithAuthorization works without a wrapper.
// Bond token can differ from the payment asset; BOND_TOKEN defaults to USDC.
const fs = require("node:fs");
const path = require("node:path");
const { ethers, network } = require("hardhat");

const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"; // native USDC on Base
const BOND_TOKEN = process.env.BOND_TOKEN || USDC_BASE;
const MIN_BOND = BigInt(process.env.MIN_BOND_RAW || "500000"); // 0.5 USDC (6 decimals)

async function main() {
  const { chainId } = await ethers.provider.getNetwork();
  const isLocal = chainId === 31337n;
  if (!isLocal && chainId !== 8453n) throw new Error(`Expected chain 8453 (Base mainnet) or 31337 (local), got ${chainId}`);

  const env = process.env;
  for (const k of ["GATE", "FACILITATOR", "PAYER"]) {
    if (!env[`${k}_PRIVATE_KEY`]) throw new Error(`Missing ${k}_PRIVATE_KEY in .env (see .env.example).`);
  }
  const addr = (k) => new ethers.Wallet(env[`${k}_PRIVATE_KEY`]).address;
  const verifiers = [addr("GATE"), addr("FACILITATOR"), addr("PAYER")];
  const threshold = 2;

  const [deployer] = await ethers.getSigners();
  const bal = await ethers.provider.getBalance(deployer.address);
  console.log(`deployer ${deployer.address}, balance ${ethers.formatEther(bal)} ETH`);
  console.log(`verifier set (2-of-3): ${verifiers.join(", ")}`);
  console.log(`bond token ${BOND_TOKEN}, min bond ${MIN_BOND}`);
  if (bal === 0n) throw new Error("Deployer is empty. Fund it with gas on Base mainnet first.");

  const receipts = await ethers.deployContract("Receipts", [BOND_TOKEN, MIN_BOND]);
  await receipts.waitForDeployment();
  const policy = await ethers.deployContract("Policy", [await receipts.getAddress(), verifiers, threshold]);
  await policy.waitForDeployment();
  const receiptsAddr = await receipts.getAddress();
  const policyAddr = await policy.getAddress();
  const w1 = await (await receipts.setPolicy(policyAddr)).wait();

  const priv = await ethers.deployContract("PrivateReceipts", [receiptsAddr]);
  await priv.waitForDeployment();
  const privPolicy = await ethers.deployContract("Policy", [receiptsAddr, verifiers, threshold]);
  await privPolicy.waitForDeployment();
  const privAddr = await priv.getAddress();
  const privPolicyAddr = await privPolicy.getAddress();
  const w2 = await (await priv.setPolicy(privPolicyAddr)).wait();
  const w3 = await (await privPolicy.setPrivateReceipts(privAddr)).wait();

  // Verify every write-once wire on chain before recording anything.
  if ((await receipts.policy()) !== policyAddr) throw new Error("Receipts.policy wiring failed");
  if ((await priv.policy()) !== privPolicyAddr) throw new Error("PrivateReceipts.policy wiring failed");
  if ((await privPolicy.privateReceipts()).toLowerCase() !== privAddr.toLowerCase()) throw new Error("Policy.privateReceipts wiring failed");
  if ((await privPolicy.threshold()) !== 2n || (await policy.threshold()) !== 2n) throw new Error("Threshold verification failed");
  for (const v of verifiers) if (!(await privPolicy.isVerifier(v)) || !(await policy.isVerifier(v))) throw new Error(`Verifier check failed: ${v}`);

  const d = {
    chainId: Number(chainId), line: "full-stack", rpc: network.config.url,
    receipts: receiptsAddr, policy: policyAddr,
    privateReceipts: privAddr, privatePolicy: privPolicyAddr,
    bondToken: BOND_TOKEN, minBond: MIN_BOND.toString(),
    paymentAsset: { symbol: "USDC", address: USDC_BASE, note: "native EIP-3009 — transferWithAuthorization works unwrapped" },
    verifiers, threshold, deployer: deployer.address,
    deployTxs: {
      receipts: receipts.deploymentTransaction().hash, policy: policy.deploymentTransaction().hash,
      privateReceipts: priv.deploymentTransaction().hash, privatePolicy: privPolicy.deploymentTransaction().hash,
      wireReceipts: w1.hash, wirePrivateReceipts: w2.hash, wirePrivatePolicy: w3.hash,
    },
  };
  const out = path.join(__dirname, "..", "deployments", `${d.chainId}-private.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(d, null, 2));
  console.log(`Receipts ${receiptsAddr} / Policy ${policyAddr}`);
  console.log(`PrivateReceipts ${privAddr} / PrivatePolicy ${privPolicyAddr}`);
  console.log(`Wired ${w1.hash} / ${w2.hash} / ${w3.hash}`);
  console.log(`Gate env: CHAIN_ID=8453 TGENTIC_ADDRESS=${receiptsAddr} POLICY_ADDRESS=${policyAddr} PRIVATE_RECEIPTS_ADDRESS=${privAddr} PRIVATE_POLICY_ADDRESS=${privPolicyAddr} USDG_ADDRESS=${USDC_BASE}`);
  console.log(`Wrote ${out}`);
}

main().catch((e) => { console.error(e.message ?? e); process.exitCode = 1; });
