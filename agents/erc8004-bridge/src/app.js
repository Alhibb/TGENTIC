// TGENTIC → ERC-8004 bridge (Step 10.1). Tails Tallied events on the source
// chain and turns each receipt into a giveFeedback call on the official
// ReputationRegistry.
//
// The spec constraint that shapes this service: giveFeedback MUST be called
// by the clientAddress (the payer) itself — there is no meta-transaction
// path. So the bridge has two modes per payer:
//   - that payer's key is configured → auto-submit giveFeedback
//   - otherwise → emit a prepared tx {to, data, feedbackURI} the payer signs
// value = rating × 20 (starred 0–100), tag1 "starred", tag2 "x402-verified",
// feedbackURI → the gate-served per-receipt file carrying proofOfPayment.
import { encodeFunctionData, getAddress, keccak256, toBytes, parseAbiItem } from "viem";

const talliedEvent = parseAbiItem("event Tallied(address indexed agent, address indexed payer, bytes32 indexed txHash, uint256 amount, uint8 rating)");

const reputationAbi = [
  { type: "function", name: "giveFeedback", stateMutability: "nonpayable", inputs: [
    { name: "agentId", type: "uint256" }, { name: "value", type: "int128" }, { name: "valueDecimals", type: "uint8" },
    { name: "tag1", type: "string" }, { name: "tag2", type: "string" }, { name: "endpoint", type: "string" },
    { name: "feedbackURI", type: "string" }, { name: "feedbackHash", type: "bytes32" }], outputs: [] },
];

export function createBridge({ publicClient, registry, agentIds, gateBase, state, payerWallets = new Map(), chain }) {
  // state: {fromBlock, cursor: {"agent:payer": count}, submitted: [txHash…], pending: […]} — caller persists.
  state.cursor = state.cursor ?? {};
  state.submitted = state.submitted ?? [];
  state.pending = state.pending ?? [];

  async function prepare(l, index) {
    const agent = getAddress(l.args.agent), payer = getAddress(l.args.payer);
    const agentId = agentIds.get(agent.toLowerCase());
    if (agentId == null) return { skipped: "no-erc8004-registration", agent, payer, index };
    const feedbackURI = `${gateBase}/erc8004/feedback/${agent}/${payer}/${index}.json`;
    // Hash the file the URI will serve — giveFeedback binds it permanently.
    let feedbackHash = "0x0000000000000000000000000000000000000000000000000000000000000000";
    try {
      const res = await fetch(feedbackURI);
      if (!res.ok) return { skipped: "feedback-file-http-error", status: res.status, agent, payer, index };
      feedbackHash = keccak256(toBytes(await res.text()));
    } catch (e) { return { skipped: "feedback-file-unreachable", agent, payer, index, error: String(e?.message ?? e) }; }
    const data = encodeFunctionData({
      abi: reputationAbi, functionName: "giveFeedback",
      args: [BigInt(agentId), BigInt(l.args.rating) * 20n, 0, "starred", "x402-verified", gateBase, feedbackURI, feedbackHash],
    });
    return { agent, payer, agentId, index, to: registry, data, feedbackURI, tallyTx: l.transactionHash };
  }

  async function scanOnce(toBlock) {
    const head = toBlock ?? (await publicClient.getBlockNumber());
    const from = BigInt(state.fromBlock ?? 0n);
    if (head <= from) return { scanned: 0, head: head.toString() };
    const logs = await publicClient.getLogs({ address: state.receipts, events: [talliedEvent], fromBlock: from, toBlock: head });
    const out = [];
    for (const l of logs) {
      // The pair index tracks the gate's per-pair Tallied order, which counts
      // EVERY receipt — so the cursor advances even when this one is skipped,
      // or the next receipt's index (and its feedbackURI/hash) would be wrong.
      const key = `${l.args.agent.toLowerCase()}:${l.args.payer.toLowerCase()}`;
      const index = state.cursor[key] ?? 0;
      const job = await prepare(l, index);
      state.cursor[key] = index + 1;
      if (job.skipped) { out.push(job); continue; }
      const wallet = payerWallets.get(job.payer.toLowerCase());
      if (wallet) {
        const hash = await wallet.sendTransaction({ to: job.to, data: job.data, chain });
        job.feedbackTx = hash;
        state.submitted.push({ ...job, data: undefined });
      } else {
        state.pending.push(job); // prepared for the payer to sign+submit itself
      }
      out.push(job);
    }
    state.fromBlock = (head + 1n).toString();
    return { scanned: logs.length, head: head.toString(), results: out };
  }

  return { scanOnce, prepare, state };
}
