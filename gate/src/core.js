// Gate core: verify a USDG payment on chain, verify the payer's signature, then record it on the contract.
import {
  createPublicClient, createWalletClient, custom, defineChain, encodePacked, getAddress, http,
  isAddress, isHash, isHex, keccak256, parseAbi, parseEventLogs, toHex,
} from "viem";
import { randomBytes } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import { manifestHash, verifyManifest } from "./manifest.js";

export const tgenticAbi = parseAbi([
  "function tally(address agent, address payer, bytes32 txHash, uint256 amount, uint8 rating)",
  "function used(bytes32) view returns (bool)",
]);

// The v2 line: writes go through the policy (m-of-n verifier signatures), not a single EOA.
export const policyAbi = parseAbi([
  "function tallyDigest(address agent, address payer, bytes32 txHash, uint256 amount, uint8 rating) view returns (bytes32)",
  "function submitTally(address agent, address payer, bytes32 txHash, uint256 amount, uint8 rating, bytes[] sigs)",
  "function privateTallyDigest(address agent, bytes32 commitment, bytes32 nullifier, bytes32 paymentRef, uint256 amount, uint8 rating) view returns (bytes32)",
  "function submitPrivateTally(address agent, bytes32 commitment, bytes32 nullifier, bytes32 paymentRef, uint256 amount, uint8 rating, bytes[] sigs)",
  "function privateReceipts() view returns (address)",
  "function isVerifier(address) view returns (bool)",
  "function receipts() view returns (address)",
  "function threshold() view returns (uint256)",
]);

// Step 8 sibling layer — the reads the gate needs pre-write.
export const privateReceiptsAbi = parseAbi([
  "function usedPaymentRef(bytes32) view returns (bool)",
  "function privateReputation(address) view returns (uint256)",
  "function privateReceipts(address) view returns (uint256)",
  "function privatePayers(address) view returns (uint256)",
  "function score(address) view returns (uint256)", // public + private, same bond gate
]);
const transferAbi = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);

// Serialize on-chain relayer submissions per wallet client so concurrent valid
// /tally requests for distinct txHashes (even across spread copies of ctx) do
// not race on the same EOA nonce.
const writeQueues = new WeakMap();
function serializeWrite(ctx, fn) {
  const key = ctx.walletClient ?? ctx;
  const prev = writeQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  writeQueues.set(key, next);
  return next;
}

export class GateError extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status; }
}

/** Chain clients. `provider` (EIP-1193) for tests; `rpcUrl` for production. The gate key is never logged. */
export function makeClients({ chainId, rpcUrl, provider, privateKey, account }) {
  const chain = defineChain({ id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl ?? "http://localhost"] } } });
  const transport = provider ? custom(provider) : http(rpcUrl);
  const signer = privateKey ? privateKeyToAccount(privateKey) : account;
  return {
    publicClient: createPublicClient({ chain, transport }),
    walletClient: signer ? createWalletClient({ chain, transport, account: signer }) : null,
  };
}

/** The message signed by the payer. Includes the chain ID so it cannot be replayed on another chain. */
/** A remote verifier (docs/remote-verifier-protocol.md): same {address,
 *  signMessage} shape as a local key, but signMessage POSTs the digest plus
 *  the evidence context to POST /attest — the remote operator verifies
 *  independently before signing. A refusal or timeout throws; the collect
 *  step counts the signer absent, never lets one veto the quorum. */
export function remoteSigner({ url, address, fetchImpl = fetch, timeoutMs = 5000 }) {
  if (!url || !/^0x[0-9a-fA-F]{40}$/.test(address ?? "")) throw new Error("remoteSigner needs { url, address }.");
  return {
    address: getAddress(address), type: "remote", url,
    async signMessage({ message }, context) {
      const digest = typeof message === "string" ? message : message?.raw;
      const res = await fetchImpl(`${String(url).replace(/\/+$/, "")}/attest`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: 1, digest, context }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.signature) throw new GateError("ATTEST_REFUSED", body?.reason ?? `remote signer ${address} refused`);
      return body.signature;
    },
  };
}

/** Collect quorum signatures over a chain-computed digest: every signer gets
 *  the digest plus the evidence context (remote signers need it to verify
 *  independently); refusals count as absent, never as a veto. Returns pairs
 *  sorted ascending by recovered address — what Policy._check requires. */
export async function collectSignatures(ctx, digest, context) {
  const settled = await Promise.all(ctx.signers.map(async (acc) => {
    try { return { sig: await acc.signMessage({ message: { raw: digest } }, context), addr: acc.address }; }
    catch { return null; }
  }));
  const pairs = settled.filter(Boolean);
  pairs.sort((a, b) => (BigInt(a.addr) < BigInt(b.addr) ? -1 : BigInt(a.addr) > BigInt(b.addr) ? 1 : 0));
  return pairs;
}

export const feedbackMessage = ({ chainId, agent, txHash, rating, manifestHash }) =>
  `TGENTIC feedback\nchain: ${chainId}\nagent: ${getAddress(agent)}\ntx: ${txHash.toLowerCase()}\nrating: ${rating}` +
  (manifestHash ? `\nmanifest: ${manifestHash.toLowerCase()}` : "");

/** Private opt-in: distinct message domain, so a public-tally signature can never be replayed as private consent (or vice versa). */
export const privateFeedbackMessage = ({ chainId, agent, txHash, rating }) =>
  `TGENTIC private feedback\nchain: ${chainId}\nagent: ${getAddress(agent)}\ntx: ${txHash.toLowerCase()}\nrating: ${rating}`;

// Step 8 primitives — same formulas as tools/poc-private-receipts.mjs.
// Phase A: the quorum derives the nullifier from the payer + a gate-held salt —
// the gate sees the payer anyway (it verified the payment), the salt keeps the
// nullifier underivable to the public, determinism keeps unique-payer honest.
export const privateCommitment = ({ payer, agent, amount, rating, salt }) =>
  keccak256(encodePacked(["address", "address", "uint256", "uint8", "bytes32"], [getAddress(payer), getAddress(agent), amount, rating, salt]));
/** Private-set counters for one agent — null when the private layer isn't
 *  configured. Read surfaces attach it as its own block, never merged into
 *  the public counters: "private" and "counted" must stay separable. */
export async function privateCounts(ctx, agent) {
  if (!ctx.privateReceipts) return null;
  const read = (fn) => ctx.publicClient.readContract({ address: ctx.privateReceipts, abi: privateReceiptsAbi, functionName: fn, args: [getAddress(agent)] });
  const [reputation, receipts, payers, score] = await Promise.all(
    ["privateReputation", "privateReceipts", "privatePayers", "score"].map(read));
  // score() on the sibling is the composed answer: public + private reputation
  // under the same bond gate — the number a consumer should quote.
  return { reputation: reputation.toString(), receipts: receipts.toString(), payers: payers.toString(), scoreTotal: score.toString() };
}

export const privateNullifier = ({ payer, agent, gateSalt }) =>
  keccak256(encodePacked(["address", "address", "bytes32"], [getAddress(payer), getAddress(agent), gateSalt]));

/** Check one tx hash. Returns { payer, amount } or throws a GateError. */
export async function verifyPayment(client, { txHash, agent, usdg, facilitators, minConfirmations }) {
  let receipt;
  try { receipt = await client.getTransactionReceipt({ hash: txHash }); }
  catch { throw new GateError("TX_NOT_FOUND", "Transaction not found or not mined yet.", 404); }
  if (receipt.status !== "success") throw new GateError("TX_FAILED", "The transaction reverted.", 422);

  const confirmations = (await client.getBlockNumber({ cacheTime: 0 })) - receipt.blockNumber + 1n; // viem caches the block number for 4s by default
  if (confirmations < BigInt(minConfirmations)) throw new GateError("NOT_CONFIRMED", `Wait for ${minConfirmations} confirmations, this one has ${confirmations}.`, 409);

  const tx = await client.getTransaction({ hash: txHash });
  if (!facilitators.has(tx.from.toLowerCase())) throw new GateError("NOT_FACILITATOR", "The payment was not settled by an approved facilitator.", 422);

  const matches = parseEventLogs({ abi: transferAbi, logs: receipt.logs, eventName: "Transfer" })
    .filter((l) => l.address.toLowerCase() === usdg.toLowerCase() && l.args.to.toLowerCase() === agent.toLowerCase());
  if (matches.length === 0) throw new GateError("NO_MATCHING_TRANSFER", "This transaction has no USDG transfer to that agent.", 422);
  if (matches.length > 1) throw new GateError("AMBIGUOUS_TRANSFER", "This transaction has more than one USDG transfer to that agent.", 422);

  const { from: payer, value: amount } = matches[0].args;
  if (amount === 0n) throw new GateError("ZERO_AMOUNT", "The transfer amount is zero.", 422);
  // shortcut: only catches a payer identical to the agent; self-dealing through other wallets needs pattern detection (manual slash).
  if (payer.toLowerCase() === agent.toLowerCase()) throw new GateError("SELF_PAYMENT", "An agent cannot pay itself.", 422);
  return { payer, amount };
}

/**
 * GET /tally/prepare — turn a settled payment into a ready-to-sign rating.
 * The buyer's tx already carries everything the receipt needs; this derives
 * payer/agent/amount on-chain and hands back the exact message + POST body.
 * ?agent= disambiguates a multi-transfer tx; ?rating=1-5 returns the final
 * message to sign, without it a template comes back.
 */
export async function prepareTally(ctx, { txHash, agent, rating }) {
  if (!isHash(txHash ?? "")) throw new GateError("BAD_TXHASH", "Send ?txHash=0x… — a 32-byte hash.", 400);
  if (agent !== null && agent !== undefined && !isAddress(agent)) throw new GateError("BAD_AGENT", "Send ?agent=0x… — a 20-byte hex address.", 400);
  const r = rating === null || rating === undefined || rating === "" ? null : Number(rating);
  if (r !== null && (!Number.isInteger(r) || r < 1 || r > 5)) throw new GateError("BAD_RATING", "Rating must be a whole number 1 to 5.", 400);

  let receipt;
  try { receipt = await ctx.publicClient.getTransactionReceipt({ hash: txHash }); }
  catch { throw new GateError("TX_NOT_FOUND", "Transaction not found or not mined yet.", 404); }
  if (receipt.status !== "success") throw new GateError("TX_FAILED", "The transaction reverted.", 422);
  const tx = await ctx.publicClient.getTransaction({ hash: txHash });
  if (!ctx.facilitators.has(tx.from.toLowerCase())) throw new GateError("NOT_FACILITATOR", "The payment was not settled by an approved facilitator.", 422);

  const transfers = parseEventLogs({ abi: transferAbi, logs: receipt.logs, eventName: "Transfer" })
    .filter((l) => l.address.toLowerCase() === ctx.usdg.toLowerCase());
  const resolved = agent ? getAddress(agent) : null;
  if (!resolved) {
    const candidates = [...new Set(transfers.map((l) => l.args.to.toLowerCase()))];
    if (candidates.length === 0) throw new GateError("NO_MATCHING_TRANSFER", "This transaction has no USDG transfer.", 422);
    if (candidates.length > 1) throw new GateError("AMBIGUOUS_TRANSFER", `More than one USDG recipient — pass ?agent= to pick one: ${candidates.join(", ")}.`, 422);
  }
  const resolvedAgent = resolved ?? getAddress(transfers[0].args.to);
  const matches = transfers.filter((l) => l.args.to.toLowerCase() === resolvedAgent.toLowerCase());
  if (matches.length === 0) throw new GateError("NO_MATCHING_TRANSFER", "This transaction has no USDG transfer to that agent.", 422);
  if (matches.length > 1) throw new GateError("AMBIGUOUS_TRANSFER", "This transaction has more than one USDG transfer to that agent.", 422);
  const { from: payer, value: amount } = matches[0].args;
  if (amount === 0n) throw new GateError("ZERO_AMOUNT", "The transfer amount is zero.", 422);
  if (payer.toLowerCase() === resolvedAgent.toLowerCase()) throw new GateError("SELF_PAYMENT", "An agent cannot pay itself.", 422);

  const used = await ctx.publicClient.readContract({ address: ctx.tgentic, abi: tgenticAbi, functionName: "used", args: [txHash] });
  const privUsed = !used && ctx.privateReceipts
    ? await ctx.publicClient.readContract({ address: ctx.privateReceipts, abi: privateReceiptsAbi, functionName: "usedPaymentRef", args: [keccak256(txHash)] })
    : false;
  if (used || privUsed) return { ready: false, reason: "ALREADY_TALLIED", txHash };

  const confirmations = (await ctx.publicClient.getBlockNumber({ cacheTime: 0 })) - receipt.blockNumber + 1n;
  const manifest = ctx.manifests?.byAgent?.get(resolvedAgent.toLowerCase()) ?? null;
  const boundHash = manifest ? manifestHash(manifest) : null;
  const confirmed = confirmations >= BigInt(ctx.minConfirmations);
  const message = r === null
    ? null
    : feedbackMessage({ chainId: ctx.chainId, agent: resolvedAgent, txHash, rating: r, manifestHash: boundHash });
  return {
    ready: confirmed,
    ...(confirmed ? {} : { reason: "NOT_CONFIRMED", confirmations: confirmations.toString(), required: ctx.minConfirmations }),
    chainId: ctx.chainId, agent: resolvedAgent, payer: getAddress(payer), amount: amount.toString(), txHash,
    ...(manifest ? { manifest } : {}),
    ...(message
      ? { message, post: { url: "/tally", body: { agent: resolvedAgent, txHash, rating: r, signature: "<payer signature over message>", ...(manifest ? { manifest } : {}) } } }
      : { messageTemplate: feedbackMessage({ chainId: ctx.chainId, agent: resolvedAgent, txHash, rating: "<1-5>", manifestHash: boundHash }), hint: "Fill <1-5> with the rating, sign the final string with the payer key, POST to /tally." }),
  };
}

/**
 * POST /tally. ctx: { publicClient, walletClient, chainId, tgentic, usdg, facilitators:Set<lowercase>, minConfirmations, inflight:Set }
 * body: { agent, txHash, rating (1-5), signature }
 */
export async function handleTally(ctx, body) {
  const { agent, txHash, rating, signature, manifest } = body ?? {};
  if (!isAddress(agent) || !isHash(txHash) || !Number.isInteger(rating) || rating < 1 || rating > 5 || !isHex(signature)) {
    throw new GateError("BAD_INPUT", "Send agent (address), txHash (32-byte hex), rating (whole number 1 to 5) and signature (hex).", 400);
  }
  const key = txHash.toLowerCase();
  if (ctx.inflight.has(key)) throw new GateError("IN_PROGRESS", "This transaction is already being processed.", 409);
  ctx.inflight.add(key);
  try {
    const used = await ctx.publicClient.readContract({ address: ctx.tgentic, abi: tgenticAbi, functionName: "used", args: [txHash] });
    if (used) throw new GateError("ALREADY_TALLIED", "This transaction has already been counted.", 409);
    // Mirror of the private path's check: a txHash already sealed privately
    // must not be counted here too — one payment, one receipt, both layers.
    if (ctx.privateReceipts) {
      const privUsed = await ctx.publicClient.readContract({ address: ctx.privateReceipts, abi: privateReceiptsAbi, functionName: "usedPaymentRef", args: [keccak256(txHash)] });
      if (privUsed) throw new GateError("ALREADY_TALLIED", "This transaction has already been counted.", 409);
    }

    // Identity-verified payment (Step 6): when the client sends the agent's
    // manifest, the payer's signature must bind that manifest's hash — the
    // rating is then committed to an identity, not just an address. When the
    // store knows a newer version, binding to a superseded one is rejected.
    let boundHash = null;
    if (manifest !== undefined) {
      const current = ctx.manifests?.byAgent?.get(agent.toLowerCase());
      boundHash = manifestHash(manifest);
      const v = await verifyManifest(manifest);
      // A delegated-key manifest cannot verify standalone — but when it is the
      // store's current version, chain resolution already established it.
      if (!v.ok && !(current && manifestHash(current) === boundHash))
        throw new GateError("MANIFEST_INVALID", `The manifest does not verify: ${v.errors[0] ?? "invalid"}.`, 400);
      if (manifest.agent.toLowerCase() !== agent.toLowerCase())
        throw new GateError("MANIFEST_MISMATCH", "The manifest's agent is not the agent being tallied.", 400);
      if (current && manifestHash(current) !== boundHash)
        throw new GateError("MANIFEST_STALE", "The manifest was superseded — bind the current version instead.", 409);
    }

    const { payer, amount } = await verifyPayment(ctx.publicClient, { txHash, agent, usdg: ctx.usdg, facilitators: ctx.facilitators, minConfirmations: ctx.minConfirmations });

    const signed = await ctx.publicClient.verifyMessage({ address: payer, message: feedbackMessage({ chainId: ctx.chainId, agent, txHash, rating, manifestHash: boundHash }), signature });
    if (!signed) throw new GateError("BAD_SIGNATURE", "The signature does not belong to the payer of this transaction.", 401);

    // v1: the gate EOA writes the tally directly. v2 (ctx.policy set): the state
    // layer only accepts the policy — the gate collects m-of-n verifier signatures
    // over the chain-computed digest and submits; the gate key carries no authority
    // of its own here, it just pays gas as the relayer.
    let pairs;
    if (ctx.policy) {
      const digest = await ctx.publicClient.readContract({ address: ctx.policy, abi: policyAbi, functionName: "tallyDigest", args: [getAddress(agent), payer, txHash, amount, rating] });
      pairs = await collectSignatures(ctx, digest, { action: "tally", chainId: ctx.chainId, policy: ctx.policy, agent: getAddress(agent), payer, txHash, amount: amount.toString(), rating, payerSignature: signature, ...(boundHash ? { manifestHash: boundHash } : {}) });
    }
    const hash = await serializeWrite(ctx, async () => {
      const usedNow = await ctx.publicClient.readContract({ address: ctx.tgentic, abi: tgenticAbi, functionName: "used", args: [txHash] });
      if (usedNow) throw new GateError("ALREADY_TALLIED", "This transaction has already been counted.", 409);
      if (ctx.privateReceipts) {
        const privUsedNow = await ctx.publicClient.readContract({ address: ctx.privateReceipts, abi: privateReceiptsAbi, functionName: "usedPaymentRef", args: [keccak256(txHash)] });
        if (privUsedNow) throw new GateError("ALREADY_TALLIED", "This transaction has already been counted.", 409);
      }
      const tx = ctx.policy
        ? await ctx.walletClient.writeContract({
            address: ctx.policy, abi: policyAbi, functionName: "submitTally",
            args: [getAddress(agent), payer, txHash, amount, rating, pairs.map((p) => p.sig)],
          })
        : await ctx.walletClient.writeContract({
            address: ctx.tgentic, abi: tgenticAbi, functionName: "tally",
            args: [getAddress(agent), payer, txHash, amount, rating],
          });
      const done = await ctx.publicClient.waitForTransactionReceipt({ hash: tx, timeout: ctx.receiptTimeoutMs ?? 60_000 });
      if (done.status !== "success") throw new GateError("TALLY_FAILED", "The tally transaction reverted.", 502);
      return tx;
    });
    return { tallyTx: hash, agent: getAddress(agent), payer, amount: amount.toString(), rating, ...(boundHash ? { manifestHash: boundHash } : {}) };
  } finally {
    ctx.inflight.delete(key);
  }
}

/**
 * POST /tally/private — Step 8 Phase A. Same payment verification as /tally;
 * the on-chain record carries commitment+nullifier instead of the payer.
 * Needs ctx.privateReceipts (sibling contract), ctx.privatePolicy (v3 path —
 * separate from ctx.policy, which stays on v2 for public tallies), and
 * ctx.nullifierSalt (gate-held secret) — all three or the feature stays off.
 * body: { agent, txHash, rating, signature }
 */
export async function handlePrivateTally(ctx, body) {
  const { agent, txHash, rating, signature } = body ?? {};
  if (!ctx.privateReceipts || !ctx.privatePolicy || !ctx.nullifierSalt)
    throw new GateError("PRIVATE_NOT_ENABLED", "Private receipts are not enabled on this gate.", 501);
  if (!isAddress(agent) || !isHash(txHash) || !Number.isInteger(rating) || rating < 1 || rating > 5 || !isHex(signature)) {
    throw new GateError("BAD_INPUT", "Send agent (address), txHash (32-byte hex), rating (whole number 1 to 5) and signature (hex).", 400);
  }
  // Share the exact same inflight key as handleTally so concurrent /tally and
  // /tally/private submissions for the same txHash cannot race across layers.
  const key = txHash.toLowerCase();
  if (ctx.inflight.has(key)) throw new GateError("IN_PROGRESS", "This transaction is already being processed.", 409);
  ctx.inflight.add(key);
  try {
    // One payment funds exactly one receipt — across BOTH layers. The public
    // `used` covers txHash directly; the private set stores keccak256(txHash).
    const used = await ctx.publicClient.readContract({ address: ctx.tgentic, abi: tgenticAbi, functionName: "used", args: [txHash] });
    if (used) throw new GateError("ALREADY_TALLIED", "This transaction has already been counted.", 409);
    const paymentRef = keccak256(txHash);
    const privUsed = await ctx.publicClient.readContract({ address: ctx.privateReceipts, abi: privateReceiptsAbi, functionName: "usedPaymentRef", args: [paymentRef] });
    if (privUsed) throw new GateError("ALREADY_TALLIED", "This transaction has already been counted.", 409);

    const { payer, amount } = await verifyPayment(ctx.publicClient, { txHash, agent, usdg: ctx.usdg, facilitators: ctx.facilitators, minConfirmations: ctx.minConfirmations });

    // The payer's signature is their opt-in to the private set — without it,
    // anyone could hide the payer of someone else's payment (or worse, force
    // a payer's public receipt into the sealed set where it can't be read).
    const signed = await ctx.publicClient.verifyMessage({ address: payer, message: privateFeedbackMessage({ chainId: ctx.chainId, agent, txHash, rating }), signature });
    if (!signed) throw new GateError("BAD_SIGNATURE", "The signature does not belong to the payer of this transaction.", 401);

    const salt = toHex(randomBytes(32));
    const commitment = privateCommitment({ payer, agent, amount, rating, salt });
    const nullifier = privateNullifier({ payer, agent, gateSalt: ctx.nullifierSalt });

    const digest = await ctx.publicClient.readContract({ address: ctx.privatePolicy, abi: policyAbi, functionName: "privateTallyDigest", args: [getAddress(agent), commitment, nullifier, paymentRef, amount, rating] });
    const pairs = await collectSignatures(ctx, digest, { action: "privateTally", chainId: ctx.chainId, policy: ctx.privatePolicy, agent: getAddress(agent), commitment, nullifier, paymentRef, amount: amount.toString(), rating });

    const hash = await serializeWrite(ctx, async () => {
      const usedNow = await ctx.publicClient.readContract({ address: ctx.tgentic, abi: tgenticAbi, functionName: "used", args: [txHash] });
      if (usedNow) throw new GateError("ALREADY_TALLIED", "This transaction has already been counted.", 409);
      const privUsedNow = await ctx.publicClient.readContract({ address: ctx.privateReceipts, abi: privateReceiptsAbi, functionName: "usedPaymentRef", args: [paymentRef] });
      if (privUsedNow) throw new GateError("ALREADY_TALLIED", "This transaction has already been counted.", 409);
      const tx = await ctx.walletClient.writeContract({
        address: ctx.privatePolicy, abi: policyAbi, functionName: "submitPrivateTally",
        args: [getAddress(agent), commitment, nullifier, paymentRef, amount, rating, pairs.map((p) => p.sig)],
      });
      const done = await ctx.publicClient.waitForTransactionReceipt({ hash: tx, timeout: ctx.receiptTimeoutMs ?? 60_000 });
      if (done.status !== "success") throw new GateError("TALLY_FAILED", "The tally transaction reverted.", 502);
      return tx;
    });
    // The preimage is returned so the caller can carry the receipt — this is
    // the portable half. Whoever holds these fields + the Merkle path can
    // prove the receipt to anyone, off-chain.
    return { tallyTx: hash, private: true, agent: getAddress(agent), commitment, salt, payer, amount: amount.toString(), rating };
  } finally {
    ctx.inflight.delete(key);
  }
}
