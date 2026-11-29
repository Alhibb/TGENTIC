// Deploys the Step 8 Phase A private line (PrivateReceipts + a second Policy
// instance) to Robinhood Chain MAINNET (4663):
//   npx hardhat run scripts/deploy-private-mainnet.js --network robinhoodMainnet
//
// The deployed v2 line is untouched: Receipts.policy is write-once and stays on
// the v2 policy, so the new Policy instance serves ONLY submitPrivateTally —
// its submitTally path would revert at the state layer if ever called.
// Wiring (all write-once): PrivateReceipts.policy := newPolicy;
// newPolicy.privateReceipts := PrivateReceipts. Verifiers: same 2-of-3 set.
const fs = require("node:fs");
const path = require("node:path");
const { ethers, network } = require("hardhat");

const RECEIPTS = process.env.RECEIPTS_ADDRESS || "0x23537F09062134e6cfD8FF8D0a49b263D93bdB27"; // v2 state layer, mainnet

async function main() {
  const { chainId } = await ethers.provider.getNetwork();
  const isLocal = chainId === 31337n;
  if (!isLocal && chainId !== 4663n) throw new Error(`Expected chain 4663 (mainnet) or 31337 (local), got ${chainId}`);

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
  console.log(`private verifier set (2-of-3): ${verifiers.join(", ")}`);
  if (bal === 0n) throw new Error("Deployer is empty. Fund it with gas on Robinhood Chain mainnet first.");

  const priv = await ethers.deployContract("PrivateReceipts", [RECEIPTS]);
  await priv.waitForDeployment();
  const pol = await ethers.deployContract("Policy", [RECEIPTS, verifiers, threshold]);
  await pol.waitForDeployment();
  const privAddr = await priv.getAddress();
  const polAddr = await pol.getAddress();

  // Write-once wiring, both directions, then verify on chain.
  const w1 = await (await priv.setPolicy(polAddr)).wait();
  const w2 = await (await pol.setPrivateReceipts(privAddr)).wait();
  if ((await priv.policy()) !== polAddr) throw new Error("PrivateReceipts.policy wiring failed");
  if ((await pol.privateReceipts()).toLowerCase() !== privAddr.toLowerCase()) throw new Error("Policy.privateReceipts wiring failed");
  if ((await pol.threshold()) !== 2n) throw new Error("Threshold verification failed");
  for (const v of verifiers) if (!(await pol.isVerifier(v))) throw new Error(`Verifier check failed: ${v}`);

  const d = {
    chainId: Number(chainId), line: "step8-private", rpc: network.config.url,
    privateReceipts: privAddr, privatePolicy: polAddr, publicReceipts: RECEIPTS,
    verifiers, threshold, deployer: deployer.address,
    deployTxs: { privateReceipts: priv.deploymentTransaction().hash, policy: pol.deploymentTransaction().hash, wireReceipts: w1.hash, wirePolicy: w2.hash },
  };
  const out = path.join(__dirname, "..", "deployments", `${d.chainId}-private.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(d, null, 2));
  console.log(`PrivateReceipts ${privAddr}`);
  console.log(`PrivatePolicy ${polAddr} (2-of-3, wired ${w1.hash} / ${w2.hash})`);
  console.log(`Gate env: PRIVATE_RECEIPTS_ADDRESS=${privAddr} PRIVATE_POLICY_ADDRESS=${polAddr} PRIVATE_NULLIFIER_SALT=<random 32-byte hex>`);
  console.log(`Wrote ${out}`);
}

main().catch((e) => { console.error(e.message ?? e); process.exitCode = 1; });
