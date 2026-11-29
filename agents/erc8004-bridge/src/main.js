// Runs the ERC-8004 bridge on a cadence (default 60s). Env:
//   RPC_URL, CHAIN_ID           — source chain (where Tallied lives)
//   RECEIPTS_ADDRESS            — the Receipts contract emitting Tallied
//   REGISTRY_ADDRESS            — official ReputationRegistry singleton
//   GATE_BASE                   — e.g. https://gate.tgentic.xyz (feedbackURI host)
//   AGENT_IDS_FILE              — {address: agentId} map (manifests/erc8004/agent-ids.json)
//   PAYER_PRIVATE_KEYS          — comma-sep keys for payers we operate (auto-submit);
//                                 payers not listed get a prepared-tx entry in state.pending
//   BRIDGE_STATE_FILE           — durable cursor + pending queue (default ./bridge-state.json)
//   BRIDGE_FROM_BLOCK           — first block to scan (default 0)
//   BRIDGE_INTERVAL_MS          — cadence (default 60000)
import fs from "node:fs";
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createBridge } from "./app.js";

const env = process.env;
const chain = { id: Number(env.CHAIN_ID || 4663), name: "tgentic-source", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [env.RPC_URL] } } };
const publicClient = createPublicClient({ chain, transport: http(env.RPC_URL) });

const agentIds = new Map(Object.entries(JSON.parse(fs.readFileSync(env.AGENT_IDS_FILE, "utf8")).agents ?? {}).map(([a, id]) => [a.toLowerCase(), id]));
const payerWallets = new Map();
for (const k of (env.PAYER_PRIVATE_KEYS ?? "").split(",").filter(Boolean)) {
  const account = privateKeyToAccount(k.trim());
  payerWallets.set(account.address.toLowerCase(), createWalletClient({ account, chain, transport: http(env.RPC_URL) }));
}

const stateFile = env.BRIDGE_STATE_FILE || "./bridge-state.json";
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : {};
state.receipts = env.RECEIPTS_ADDRESS;
state.fromBlock = state.fromBlock ?? env.BRIDGE_FROM_BLOCK ?? "0";
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));

const bridge = createBridge({
  publicClient,
  registry: env.REGISTRY_ADDRESS || "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63",
  agentIds, gateBase: env.GATE_BASE, state, payerWallets, chain,
});

const interval = Number(env.BRIDGE_INTERVAL_MS || 60000);
async function tick() {
  try {
    const r = await bridge.scanOnce();
    if (r.scanned) console.log(`[bridge] ${r.scanned} receipt(s) → feedback (head ${r.head})`);
    save();
  } catch (e) {
    console.error("[bridge] tick failed:", e?.shortMessage ?? e?.message ?? e); // cadence survives a bad tick
  }
}
console.log(`[bridge] every ${interval}ms — ${payerWallets.size} auto-submit payer(s), others → pending queue`);
await tick();
setInterval(tick, interval);
