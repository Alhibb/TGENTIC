// Production entry point: read configuration from .env, start the server.
import { getAddress, isAddress, keccak256, toBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { makeClients, policyAbi } from "./core.js";
import { loadManifestStore } from "./manifest.js";
import { createServer } from "./server.js";
import fs from "node:fs";

try { process.loadEnvFile(".env"); } catch {} // optional .env in the gate dir; missing values get a clear error below

// Last-resort safety net (F3 lesson): every request handler is async, so any
// rejection we failed to anticipate would otherwise be an unhandled rejection,
// which exits Node by default — a remote crash. Keep serving and log loudly
// instead; a broken request must never take the whole gate down. This does not
// replace handling errors at the source — a message here is a bug to fix.
const survived = (kind) => (err) => console.error(`[BUG:${kind}] the process survived — fix this path:`, err?.shortMessage ?? err?.message ?? err);
process.on("unhandledRejection", survived("unhandledRejection"));
process.on("uncaughtException", survived("uncaughtException"));

const env = process.env;
const need = (k) => { if (!env[k]) { console.error(`Missing ${k} in .env (see .env.example).`); process.exit(1); } return env[k]; };

const chainId = Number(env.CHAIN_ID ?? 4663);
const rpcUrl = env.RPC_URL ?? "https://rpc.mainnet.chain.robinhood.com";
const tgentic = need("TGENTIC_ADDRESS");
const usdg = env.USDG_ADDRESS ?? "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const facilitators = need("FACILITATORS").split(",").map((s) => s.trim()).filter(Boolean);
for (const a of [tgentic, usdg, ...facilitators]) if (!isAddress(a)) { console.error(`Not an address: ${a}`); process.exit(1); }

const { publicClient, walletClient } = makeClients({ chainId, rpcUrl, privateKey: need("GATE_PRIVATE_KEY") });

const remote = await publicClient.getChainId();
if (remote !== chainId) { console.error(`RPC is on chain ${remote}, expected ${chainId}.`); process.exit(1); }

// v2 mode: writes go through the policy (m-of-n verifier signatures). The gate
// itself is only the relayer — its key pays gas, the verifier signatures carry
// the authority. Transition phase: the verifier keys live in this process, the
// same hands as before, but every write now proves the m-of-n path on chain.
const policy = env.POLICY_ADDRESS ? getAddress(env.POLICY_ADDRESS) : null;
const signers = (env.VERIFIER_KEYS || "").split(",").map((s) => s.trim()).filter(Boolean).map((k) => privateKeyToAccount(k));
if (policy) {
  const required = Number(await publicClient.readContract({ address: policy, abi: policyAbi, functionName: "threshold" }));
  const uniqueSigners = new Set(signers.map((s) => s.address.toLowerCase()));
  if (uniqueSigners.size !== signers.length) { console.error("VERIFIER_KEYS contains duplicate verifier keys."); process.exit(1); }
  if (uniqueSigners.size < required) { console.error(`POLICY_ADDRESS requires ${required} distinct verifier key(s), but VERIFIER_KEYS holds ${uniqueSigners.size}.`); process.exit(1); }
  // Reads and writes must target the same state layer: the policy writes to its
  // wired Receipts, and TGENTIC_ADDRESS is what the used-check reads.
  const wired = await publicClient.readContract({ address: policy, abi: policyAbi, functionName: "receipts" });
  if (wired.toLowerCase() !== tgentic.toLowerCase()) { console.error(`TGENTIC_ADDRESS (${tgentic}) is not the policy's Receipts (${wired}) — reads and writes would diverge.`); process.exit(1); }
  for (const s of signers) {
    const ok = await publicClient.readContract({ address: policy, abi: policyAbi, functionName: "isVerifier", args: [s.address] });
    if (!ok) { console.error(`VERIFIER_KEYS contains a non-verifier of the policy: ${s.address}`); process.exit(1); }
  }
  console.log(`v2 policy mode: ${signers.length}/${required} verifier key(s), submitter ${walletClient.account.address}`);
}
// Without a policy the gate writes tallies with its own key — the single-EOA
// authority the v2 line exists to remove. That mode must be opted into
// explicitly; a missing POLICY_ADDRESS must never silently re-enable it.
if (!policy && env.ALLOW_V1_MODE !== "1") {
  console.error("POLICY_ADDRESS is not set — refusing to boot. In v1 mode this key writes tallies directly, bypassing the verifier quorum. Set POLICY_ADDRESS + VERIFIER_KEYS, or set ALLOW_V1_MODE=1 to run legacy v1 mode intentionally (archive/testing only).");
  process.exit(1);
}
if (!policy) console.warn("ALLOW_V1_MODE=1 — legacy v1 mode: the gate key writes tallies directly, no policy quorum.");

// Paid audit endpoint (/audit/report). AUDITOR_KEY signs reports with the
// auditor identity; settlement goes through the facilitator wallet, which must
// be in FACILITATORS or the sale will not tally as a receipt. Disabled when no
// auditor key is configured.
let audit = null;
if (env.AUDITOR_KEY) {
  const auditorAccount = privateKeyToAccount(env.AUDITOR_KEY);
  const settlerKey = env.AUDITOR_SETTLER_KEY ?? env.FACILITATOR_PRIVATE_KEY;
  const settler = settlerKey
    ? makeClients({ chainId, rpcUrl, privateKey: settlerKey }).walletClient
    : walletClient;
  if (!facilitators.some((f) => f.toLowerCase() === settler.account.address.toLowerCase()))
    console.warn(`audit settler ${settler.account.address} is not in FACILITATORS — sales will settle but not tally`);
  audit = {
    account: auditorAccount,
    settler,
    payTo: getAddress(env.AUDITOR_PAY_TO ?? auditorAccount.address),
    amount: env.AUDITOR_PRICE_ATOMIC ?? "10000",
    name: env.AUDITOR_NAME ?? "TGENTIC auditor",
    ...(env.AUDITOR_AGENT_ID ? { agentId: Number(env.AUDITOR_AGENT_ID) } : {}),
  };
}

// POST /settle — the self-serve path: any payer signs a TransferWithAuthorization
// and this wallet broadcasts it. The wallet must be in FACILITATORS or the
// settled payment will never tally (verifyPayment requires tx.from in the set).
const settlerKey = env.SETTLER_PRIVATE_KEY ?? env.FACILITATOR_PRIVATE_KEY;
const settler = settlerKey ? makeClients({ chainId, rpcUrl, privateKey: settlerKey }).walletClient : null;
if (settler && !facilitators.some((f) => f.toLowerCase() === settler.account.address.toLowerCase()))
  console.warn(`settler ${settler.account.address} is not in FACILITATORS — settled payments will not tally`);
if (settler) console.log(`self-serve settle enabled — broadcasting via ${settler.account.address}`);

const manifestsDir = [env.MANIFESTS_DIR,
  new URL("../manifests/", import.meta.url).pathname,   // gate/manifests
  new URL("../../manifests/", import.meta.url).pathname] // repo manifests/
  .find((d) => d && fs.existsSync(d));

const ctx = {
  publicClient, walletClient, chainId, audit, settler,
  tgentic: getAddress(tgentic), usdg: getAddress(usdg),
  policy, signers,
  facilitators: new Set(facilitators.map((a) => a.toLowerCase())),
  // Robinhood blocks land ~0.33s apart — 3 confirmations is ~1s of reorg
  // cover. 30 blocks ≈ 10s; still cheap latency, meaningfully harder to fake.
  minConfirmations: Number(env.MIN_CONFIRMATIONS ?? 30),
  detectFromBlock: BigInt(env.DETECT_FROM_BLOCK ?? 122_282_476), // v2 Receipts deploy block
  // Step 8 Phase A: private receipts stay off until the sibling contract and a
  // gate-held nullifier salt are configured. No partial wiring — a salt
  // without the contract (or vice versa) would silently misbehave.
  privateReceipts: env.PRIVATE_RECEIPTS_ADDRESS ? getAddress(env.PRIVATE_RECEIPTS_ADDRESS) : null,
  privatePolicy: env.PRIVATE_POLICY_ADDRESS ? getAddress(env.PRIVATE_POLICY_ADDRESS) : null,
  nullifierSalt: env.PRIVATE_NULLIFIER_SALT ? keccak256(toBytes(env.PRIVATE_NULLIFIER_SALT)) : null,
  // Step 9.4: registered dispute auditors — addresses a payer may delegate
  // evidence reads to via a viewing grant. Registration alone sees nothing;
  // each read still needs a grant signed by the evidence owner.
  disputeAuditors: new Set((env.DISPUTE_AUDITORS || "").split(",").map((a) => a.trim().toLowerCase()).filter((a) => /^0x[0-9a-f]{40}$/.test(a))),
  inflight: new Set(),
  // Step 6: verified manifests loaded once. Candidates cover both layouts:
  // repo-root manifests/ (dev) and gate/manifests/ (Railway deploys gate/ as
  // the service root). resolveManifests() drops everything after a gap or an
  // unauthorized signer, so what lands here is the trusted tip only.
  // Step 10.1: the outside world's verdict — ERC-8004 getSummary per agent,
  // labeled external and never merged into the TGENTIC score. agentIds map
  // lives at <manifestsDir>/erc8004/agent-ids.json ({address: agentId}).
  erc8004: (() => {
    const f = manifestsDir && fs.existsSync(`${manifestsDir}/erc8004/agent-ids.json`)
      ? JSON.parse(fs.readFileSync(`${manifestsDir}/erc8004/agent-ids.json`, "utf8")) : {};
    const agentIds = new Map(Object.entries(f).map(([a, id]) => [a.toLowerCase(), Number(id)]));
    return agentIds.size ? { registry: getAddress(env.ERC8004_REPUTATION_REGISTRY ?? "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63"), agentIds } : null;
  })(),
  manifests: await loadManifestStore(manifestsDir),
};

// Step 8 sanity: a configured private layer must be the one the policy wired.
// Skipped entirely when unset — the deployed v2 policy predates the function.
if (ctx.privateReceipts || ctx.privatePolicy || ctx.nullifierSalt) {
  if (!(ctx.privateReceipts && ctx.privatePolicy && ctx.nullifierSalt)) { console.error("Private tallies need all of PRIVATE_RECEIPTS_ADDRESS, PRIVATE_POLICY_ADDRESS, PRIVATE_NULLIFIER_SALT."); process.exit(1); }
  const wired = await publicClient.readContract({ address: ctx.privatePolicy, abi: policyAbi, functionName: "privateReceipts" })
    .catch(() => { console.error("PRIVATE_POLICY_ADDRESS does not expose privateReceipts() — a v3 policy deployment is required."); process.exit(1); });
  if (wired.toLowerCase() !== ctx.privateReceipts.toLowerCase()) { console.error(`PRIVATE_RECEIPTS_ADDRESS ${ctx.privateReceipts} does not match the private policy's wired layer ${wired}.`); process.exit(1); }
  console.log(`step-8 private layer: ${ctx.privateReceipts} via ${ctx.privatePolicy}`);
}

const port = Number(env.PORT ?? 8788); // 8787 left reserved
createServer(ctx, { allowedOrigin: env.ALLOWED_ORIGIN ?? "*", webDist: env.WEB_DIST || "" }).listen(port, () => {
  console.log(`TGENTIC gate on :${port}, chain ${chainId}, gate ${walletClient.account.address}, ${facilitators.length} facilitator(s).`);
});
