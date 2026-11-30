// Paid audit endpoint, merged into the gate — the same x402 "exact" flow the
// standalone agents/auditor service runs, but settled directly on chain by our
// own whitelisted facilitator wallet instead of an external facilitator. That
// removes the facilitator-availability dependency (a facilitator that has no
// gas cannot settle) while keeping the wire format identical: PAYMENT-SIGNATURE
// in, PAYMENT-RESPONSE out, EIP-3009 transferWithAuthorization on USDG.
import { getAddress } from "viem";
import { assessAgent } from "./heuristics.js";
import { manifestHash, manifestMessage } from "./manifest.js";
import { privateCounts } from "./core.js";
import { renderReportHtml } from "../../sdk/src/report-html.js";
import { USDG_DOMAIN, broadcastAuthorization, verifyAuthorization } from "./settle.js";

export const REPORT_TYPE = "tgentic/audit-report/1";

const receiptsAbi = [
  { type: "function", name: "score", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "reputation", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "receipts", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "payers", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "bond", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "minBond", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
];

const b64 = (s) => Buffer.from(s, "utf8").toString("base64");

// Reputation-weighted pricing: a buyer with a counted score pays less. The
// discount curve is public — same function prices the 402 offer, the quote
// endpoint, and the verification of whatever the buyer actually signed.
export const PRICE_TIERS = [
  { minScore: 1_000_000n, discountBps: 5000, label: "trusted (score ≥ 1M)" },
  { minScore: 100_000n, discountBps: 2500, label: "established (score ≥ 100k)" },
];
export function priceForScore(score, counted, base) {
  const b = BigInt(base);
  if (!counted) return { amount: b, discountBps: 0, tier: "unrated" };
  for (const t of PRICE_TIERS)
    if (score >= t.minScore) {
      const amount = (b * (10_000n - BigInt(t.discountBps))) / 10_000n;
      return { amount, discountBps: t.discountBps, tier: t.label };
    }
  return { amount: b, discountBps: 0, tier: "standard" };
}

/** The price a specific buyer pays — reads their counted score on chain (composed with private layer when configured). */
export async function auditPrice(ctx, buyer) {
  const base = BigInt(ctx.audit.amount);
  if (!buyer) return { amount: base, discountBps: 0, tier: "standard", score: "0", counted: false };
  const addr = getAddress(buyer.toLowerCase());
  const [pubScore, priv] = await Promise.all([
    ctx.publicClient.readContract({ address: ctx.tgentic, abi: receiptsAbi, functionName: "score", args: [addr] }),
    privateCounts(ctx, addr),
  ]);
  const score = priv ? BigInt(priv.scoreTotal) : pubScore;
  const counted = score > 0n;
  return { ...priceForScore(score, counted, base), score: score.toString(), counted };
}

/** The payment terms a buyer must satisfy — one asset, one network, and a
 *  price that shrinks with the buyer's own reputation. */
export function auditRequirements(ctx, price) {
  const a = ctx.audit;
  return {
    scheme: "exact",
    network: `eip155:${ctx.chainId}`,
    asset: ctx.usdg,
    amount: (price?.amount ?? BigInt(a.amount)).toString(),
    payTo: a.payTo,
    maxTimeoutSeconds: 300,
    extra: USDG_DOMAIN,
  };
}

const summarize = ({ receipts, payers, counted, flagged, flags, manifest, priv }) => {
  const privN = priv ? BigInt(priv.receipts) : 0n;
  if (receipts === 0n && privN === 0n)
    return "No paid work is recorded for this agent — there is nothing to verify, not even a baseline.";
  const parts = [
    receipts === 0n
      ? "no public receipts"
      : `${receipts.toString()} receipt${receipts === 1n ? "" : "s"} from ${payers.toString()} unique payer${payers === 1n ? "" : "s"}`,
  ];
  if (privN > 0n)
    parts.push(`${privN.toString()} sealed receipt${privN === 1n ? "" : "s"} in the private set (payers withheld; composed score ${priv.scoreTotal})`);
  if (!counted) parts.push("bond below the counting threshold, so the score is hidden");
  if (flagged) parts.push(`manipulation heuristics flagged: ${flags.join(", ")}`);
  else parts.push("no manipulation flags");
  if (!manifest) parts.push("no signed identity manifest");
  return `Paid-work record: ${parts.join("; ")}.`;
};

/** Independent read of the subject's record, signed by the auditor key. */
export async function buildAuditReport(ctx, agent) {
  const subject = getAddress(agent.toLowerCase());
  const read = (fn, args = [subject]) => ctx.publicClient.readContract({ address: ctx.tgentic, abi: receiptsAbi, functionName: fn, args });
  const [score, bond, receipts, payers, reputation, minBond, risk, priv] = await Promise.all(
    ["score", "bond", "receipts", "payers", "reputation"].map((fn) => read(fn))
      .concat([
        read("minBond", []),
        assessAgent(ctx.publicClient, { address: ctx.tgentic, agent: subject, fromBlock: ctx.detectFromBlock }),
        privateCounts(ctx, subject),
      ]),
  );
  const m = ctx.manifests?.byAgent?.get(subject.toLowerCase());
  const manifest = m ? {
    name: m.name, version: m.version, agentId: m.agentId ?? null,
    demo: m.demo === true, manifestHash: manifestHash(m), verified: true,
  } : null;
  const counted = bond >= minBond;
  const a = ctx.audit;
  const report = {
    type: REPORT_TYPE,
    auditor: { name: a.name, agent: a.account.address, ...(a.agentId !== undefined ? { agentId: a.agentId } : {}) },
    subject: { agent: subject, manifest },
    financials: {
      score: score.toString(), reputation: reputation.toString(), receipts: receipts.toString(),
      payers: payers.toString(), bond: bond.toString(), counted,
      ...(priv ? { private: priv } : {}),
    },
    risk: {
      flagged: risk.flagged, flags: risk.flags,
      topPayerShareBps: risk.topPayerShareBps, topAmount: String(risk.topAmount), intervalCount: risk.intervalCount,
    },
    summary: summarize({ receipts, payers, counted, flagged: risk.flagged, flags: risk.flags, manifest, priv }),
    issuedAt: new Date().toISOString(),
    // Everything the buyer receives must be inside the signed document — a
    // field added after signing breaks the "body minus signature" invariant
    // that offline verification depends on.
    tgentic: {
      gate: "https://www.tgentic.xyz/tally",
      next: "Take the transaction hash from the PAYMENT-RESPONSE header and GET https://www.tgentic.xyz/tally/prepare?txHash=<tx>&rating=<1-5> — sign the returned message with the wallet that paid and POST it to /tally. That is how this audit becomes a receipt.",
    },
  };
  const signature = await a.account.signMessage({ message: manifestMessage(report) });
  return { ...report, signature };
}

/** Decode and check the buyer's EIP-3009 authorization — the audit's own rules
 *  (scheme, network, payTo, price floor) on top of the shared authorization
 *  checks in settle.js. */
async function verifyPayment(ctx, payload) {
  const a = ctx.audit;
  const invalid = (reason) => ({ isValid: false, invalidReason: reason });
  const auth = payload?.payload?.authorization;
  const accepted = payload?.accepted;
  if (accepted?.scheme !== "exact" || accepted?.network !== `eip155:${ctx.chainId}`) return invalid("unsupported_scheme_or_network");
  if (accepted?.asset && accepted.asset.toLowerCase() !== ctx.usdg.toLowerCase()) return invalid("asset_mismatch");
  // The buyer's price is whatever their reputation earns them — recompute it
  // for the signer rather than trusting a stale offer amount. Overpayment is
  // the buyer's explicit choice in the signature; underpayment is rejected.
  let from;
  try { from = getAddress(auth?.from ?? ""); } catch { return invalid("malformed_authorization"); }
  const price = await auditPrice(ctx, from);
  return verifyAuthorization(ctx, {
    authorization: auth, signature: payload?.payload?.signature,
    payTo: a.payTo, minValue: price.amount,
  });
}

/** Submit the authorization from the gate's facilitator wallet — any EOA can relay
 *  a valid EIP-3009 signature; ours is also in the gate's facilitator set, so the
 *  resulting Transfer tallies as a receipt like every other sale. A broadcast
 *  failure propagates — the caller reports it as "settlement_failed". */
async function settlePayment(ctx, payload) {
  const auth = payload.payload.authorization;
  const { txHash, ok } = await broadcastAuthorization(ctx, ctx.audit.settler, auth, payload.payload.signature);
  if (!ok) return { success: false, errorReason: "transaction_failed", transaction: txHash, network: `eip155:${ctx.chainId}`, payer: getAddress(auth.from) };
  return { success: true, transaction: txHash, network: `eip155:${ctx.chainId}`, payer: getAddress(auth.from) };
}

/**
 * GET /audit/report?agent= — the payment-gated audit.
 * Returns { status, headers, body } for the caller to send.
 */
export async function handleAudit(ctx, req) {
  const q = new URL(req.url, "https://x").searchParams;
  const agent = q.get("agent") ?? "";
  if (!/^0x[0-9a-fA-F]{40}$/.test(agent))
    return { status: 400, headers: {}, body: { error: "BAD_AGENT", message: "Send ?agent=0x… — a 20-byte hex address." } };
  const buyerParam = q.get("buyer") ?? "";
  const buyer = /^0x[0-9a-fA-F]{40}$/.test(buyerParam) ? buyerParam : null;
  const price = await auditPrice(ctx, buyer);

  const requirements = auditRequirements(ctx, price);
  const resource = {
    url: `https://www.tgentic.xyz/audit/report?agent=${agent}`,
    description: "Signed agent-trust audit: on-chain score, receipt trail, manipulation heuristics and identity manifest — verified and attested by the auditor",
    mimeType: "application/json",
  };
  const paymentRequired = { x402Version: 2, error: "Payment required", resource, accepts: [requirements],
    ...(buyer ? { pricing: { buyer: getAddress(buyer.toLowerCase()), tier: price.tier, discountBps: price.discountBps, buyerScore: price.score, base: ctx.audit.amount } } : {}) };
  const need402 = (error) => ({
    status: 402,
    headers: { "payment-required": b64(JSON.stringify({ ...paymentRequired, error })), "cache-control": "no-store" },
    body: { ...paymentRequired, error },
  });

  const header = req.headers["payment-signature"] || req.headers["x-payment"];
  if (!header) return need402("Payment required");

  let payload;
  try { payload = JSON.parse(Buffer.from(String(header), "base64").toString("utf8")); }
  catch { return need402("Malformed PAYMENT-SIGNATURE header"); }

  let verdict;
  try { verdict = await verifyPayment(ctx, payload); }
  catch (e) {
    console.error("audit verify failed:", e?.shortMessage ?? e?.message ?? e);
    return need402("verification_failed");
  }
  if (!verdict.isValid) return need402(verdict.invalidReason);

  // Build before settle: if the report cannot be produced there is nothing to sell.
  let report;
  try { report = await buildAuditReport(ctx, agent); }
  catch (e) {
    console.error("audit report failed:", e?.shortMessage ?? e?.message ?? e);
    return { status: 500, headers: {}, body: { error: "INTERNAL", message: "The report could not be built." } };
  }

  let settle;
  try { settle = await settlePayment(ctx, payload); }
  catch (e) {
    console.error("audit settle failed:", e?.shortMessage ?? e?.message ?? e);
    settle = { success: false, errorReason: "settlement_failed", transaction: "", network: `eip155:${ctx.chainId}` };
  }
  if (!settle.success)
    return { status: 402, headers: { "payment-response": b64(JSON.stringify(settle)) }, body: { error: "settlement_failed", reason: settle.errorReason, transaction: settle.transaction } };

  // The deliverable: JSON for machines, a self-contained HTML certificate when
  // asked (?format=html or a browser Accept) — same signed fields either way.
  const wantsHtml = q.get("format") === "html" || req.headers.accept?.includes("text/html");
  return {
    status: 200,
    headers: { "payment-response": b64(JSON.stringify(settle)), ...(wantsHtml ? { "content-type": "text/html; charset=utf-8" } : {}) },
    body: wantsHtml ? renderReportHtml(report, { settleTx: settle.transaction }) : report,
  };
}
