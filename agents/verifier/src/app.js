// Reference remote verifier (docs/remote-verifier-protocol.md).
// A second operator runs this on their own infrastructure, holds their own
// key, and answers POST /attest — independently verifying the evidence in
// `context` before signing. No blind signing: an attester that can't check
// is worse than no attester.
//
// Zero web-framework deps — plain node:http, like the gate server.
import http from "node:http";
import { encodeAbiParameters, getAddress, isHex, keccak256, parseAbi, parseEventLogs } from "viem";

const DOMAIN = keccak256(Buffer.from("TGENTIC-Policy-v2"));
const transferAbi = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
const receiptsAbi = parseAbi(["function used(bytes32) view returns (bool)"]);
const privateReceiptsAbi = parseAbi(["function usedPaymentRef(bytes32) view returns (bool)"]);
const policyAbi = parseAbi([
  "function receipts() view returns (address)",
  "function privateReceipts() view returns (address)",
]);

const MAX_BODY = 16_384;

const feedbackMessage = ({ chainId, agent, txHash, rating, manifestHash }) =>
  `TGENTIC feedback\nchain: ${chainId}\nagent: ${getAddress(agent.toLowerCase())}\ntx: ${txHash.toLowerCase()}\nrating: ${rating}` +
  (manifestHash ? `\nmanifest: ${manifestHash.toLowerCase()}` : "");

const tallyDigest = ({ chainId, policy, agent, payer, txHash, amount, rating }) =>
  keccak256(encodeAbiParameters(
    [
      { type: "bytes32" }, { type: "string" }, { type: "uint256" }, { type: "address" },
      { type: "address" }, { type: "address" }, { type: "bytes32" }, { type: "uint256" }, { type: "uint8" },
    ],
    [DOMAIN, "tally", BigInt(chainId), policy, agent, payer, txHash, BigInt(amount), rating],
  ));

const refused = (reason) => ({ refused: true, reason });

/**
 * Independent verification for a `tally` context — the attester re-reads the
 * payment on its own RPC instead of trusting the requester's claims, and
 * verifies the payer's EIP-191 rating signature before co-signing.
 * @returns {Promise<string|null>} refusal reason, or null when it checks out.
 */
async function checkTally({ publicClient, policy, usdg, facilitators, minConfirmations = 1 }, ctx) {
  const { chainId, agent, payer, txHash, amount, rating, payerSignature, manifestHash } = ctx ?? {};
  if (!/^0x[0-9a-fA-F]{40}$/.test(agent ?? "") || !/^0x[0-9a-fA-F]{40}$/.test(payer ?? "") || !/^0x[0-9a-f]{64}$/.test(txHash ?? ""))
    return "malformed_context";
  if (BigInt(amount ?? 0) <= 0n || !Number.isInteger(rating) || rating < 1 || rating > 5) return "malformed_context";
  if (payer.toLowerCase() === agent.toLowerCase()) return "self_payment";
  if (!isHex(payerSignature)) return "missing_payer_signature";

  const localChainId = await publicClient.getChainId().catch(() => null);
  if (localChainId !== null && Number(chainId) !== Number(localChainId)) return "chain_mismatch";

  const sigOk = await publicClient.verifyMessage({
    address: getAddress(payer.toLowerCase()),
    message: feedbackMessage({ chainId, agent, txHash, rating, manifestHash }),
    signature: payerSignature,
  }).catch(() => false);
  if (!sigOk) return "bad_payer_signature";

  let receipt;
  try { receipt = await publicClient.getTransactionReceipt({ hash: txHash }); }
  catch { return "payment_not_found"; }
  if (receipt.status !== "success") return "payment_failed";
  const confirmations = (await publicClient.getBlockNumber({ cacheTime: 0 })) - receipt.blockNumber + 1n;
  if (confirmations < BigInt(minConfirmations)) return "not_confirmed";
  if (facilitators?.size && !facilitators.has(receipt.from.toLowerCase())) return "not_facilitator";

  const match = parseEventLogs({ abi: transferAbi, logs: receipt.logs, eventName: "Transfer" })
    .filter((l) => l.address.toLowerCase() === usdg.toLowerCase()
      && l.args.to.toLowerCase() === agent.toLowerCase()
      && l.args.from.toLowerCase() === payer.toLowerCase()
      && l.args.value === BigInt(amount));
  if (match.length !== 1) return "payment_mismatch";

  // already tallied? the quorum must not sign a second receipt for one payment
  const receipts = await publicClient.readContract({ address: policy, abi: policyAbi, functionName: "receipts" }).catch(() => null);
  if (receipts) {
    const used = await publicClient.readContract({ address: receipts, abi: receiptsAbi, functionName: "used", args: [txHash] }).catch(() => false);
    if (used) return "already_tallied";
  }
  const privReceipts = await publicClient.readContract({ address: policy, abi: policyAbi, functionName: "privateReceipts" }).catch(() => null);
  if (privReceipts && privReceipts !== "0x0000000000000000000000000000000000000000") {
    const privUsed = await publicClient.readContract({ address: privReceipts, abi: privateReceiptsAbi, functionName: "usedPaymentRef", args: [keccak256(txHash)] }).catch(() => false);
    if (privUsed) return "already_tallied";
  }
  return null;
}

/**
 * createApp({ account, publicClient, policy, usdg, facilitators, minConfirmations })
 * account: a viem LocalAccount holding THIS verifier's key — its identity.
 * Returns an http request handler for POST /attest + GET /health.
 */
export function createHandler({ account, publicClient, policy, usdg, facilitators = new Set(), minConfirmations = 1 }) {
  const send = (res, status, body) => {
    const s = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "x-content-type-options": "nosniff" }).end(s);
  };

  return async (req, res) => {
    if (req.method === "GET" && req.url === "/health")
      return send(res, 200, { ok: true, signer: account.address, policy });
    if (req.method !== "POST" || req.url !== "/attest")
      return send(res, 404, { error: "NOT_FOUND" });

    let body = "";
    try {
      for await (const chunk of req) { body += chunk; if (body.length > MAX_BODY) return send(res, 413, { refused: true, reason: "too_large" }); }
    } catch { return; }
    let msg;
    try { msg = JSON.parse(body); } catch { return send(res, 400, refused("bad_json")); }
    const { version, digest, context } = msg ?? {};
    if (version !== 1) return send(res, 200, refused("unsupported_version"));
    if (!/^0x[0-9a-f]{64}$/.test(digest ?? "")) return send(res, 200, refused("malformed_digest"));
    if (!context || context.policy?.toLowerCase() !== policy.toLowerCase())
      return send(res, 200, refused("policy_mismatch"));

    // Never sign what we cannot independently check.
    if (context.action === "tally") {
      const recomputed = tallyDigest({
        chainId: context.chainId, policy, agent: context.agent, payer: context.payer,
        txHash: context.txHash, amount: context.amount, rating: context.rating,
      });
      if (recomputed !== digest) return send(res, 200, refused("digest_mismatch"));
      const reason = await checkTally({ publicClient, policy, usdg, facilitators, minConfirmations }, context);
      if (reason) return send(res, 200, refused(reason));
    } else {
      return send(res, 200, refused("unsupported_action"));
    }

    const signature = await account.signMessage({ message: { raw: digest } });
    return send(res, 200, { signer: account.address, signature });
  };
}

export function createServer(opts) {
  return http.createServer(createHandler(opts));
}
