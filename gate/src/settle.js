// EIP-3009 settlement — the shared machinery behind every payment this gate
// relays: verify a payer's TransferWithAuthorization off-chain (all the cheap
// rejects before gas), then broadcast it through a facilitator wallet.
// Two surfaces sit on top: the audit endpoint (payTo-locked, price-checked)
// and POST /settle (any agent, any amount — the self-serve path so a payer
// never has to wait on us).
import { getAddress, isHex, hexToSignature, parseEventLogs } from "viem";
import { GateError } from "./core.js";

export const USDG_DOMAIN = { name: "Global Dollar", version: "1" };

export const usdgAbi = [
  {
    type: "function", name: "transferWithAuthorization", stateMutability: "nonpayable", outputs: [],
    inputs: [
      { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
      { name: "v", type: "uint8" }, { name: "r", type: "bytes32" }, { name: "s", type: "bytes32" },
    ],
  },
  {
    type: "function", name: "authorizationState", stateMutability: "view", outputs: [{ type: "bool" }],
    inputs: [{ name: "authorizer", type: "address" }, { name: "nonce", type: "bytes32" }],
  },
  {
    type: "function", name: "balanceOf", stateMutability: "view", outputs: [{ type: "uint256" }],
    inputs: [{ name: "a", type: "address" }],
  },
];

export const transferEvent = [{ type: "event", name: "Transfer", inputs: [
  { type: "address", name: "from", indexed: true }, { type: "address", name: "to", indexed: true }, { type: "uint256", name: "value" },
] }];

export const authTypes = {
  TransferWithAuthorization: [
    { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
  ],
};

/** Decode and check a payer's EIP-3009 authorization — every cheap reject
 *  before gas: shape, timing, the EIP-712 signature under USDG's domain,
 *  an unspent nonce, and a funded payer. payTo/minValue are caller rules
 *  (the audit pins both; /settle pins neither). */
export async function verifyAuthorization(ctx, { authorization: auth, signature, payTo, minValue }) {
  const invalid = (reason) => ({ isValid: false, invalidReason: reason });
  if (!auth || !isHex(signature)) return invalid("malformed_payload");
  let to, value, validAfter, validBefore, from;
  try {
    from = getAddress(auth.from); to = getAddress(auth.to);
    value = BigInt(auth.value); validAfter = BigInt(auth.validAfter); validBefore = BigInt(auth.validBefore);
  } catch { return invalid("malformed_authorization"); }
  if (!isHex(auth.nonce) || auth.nonce.length !== 66) return invalid("malformed_authorization");
  if (payTo && to.toLowerCase() !== payTo.toLowerCase()) return invalid("recipient_mismatch");
  if (minValue !== undefined && value < minValue) return invalid("amount_mismatch");
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (now < validAfter) return invalid("authorization_not_yet_valid");
  if (now >= validBefore) return invalid("authorization_expired");
  // The signature must recover the authorizer under USDG's EIP-712 domain —
  // the same message the token contract itself checks inside the settle call.
  try {
    const ok = await ctx.publicClient.verifyTypedData({
      address: from,
      domain: { ...USDG_DOMAIN, chainId: ctx.chainId, verifyingContract: ctx.usdg },
      types: authTypes, primaryType: "TransferWithAuthorization",
      message: { from, to, value, validAfter, validBefore, nonce: auth.nonce },
      signature,
    });
    if (!ok) return invalid("invalid_signature");
  } catch { return invalid("invalid_signature"); }
  // A spent nonce settles nothing — check before spending gas.
  const used = await ctx.publicClient.readContract({
    address: ctx.usdg, abi: usdgAbi, functionName: "authorizationState", args: [from, auth.nonce],
  });
  if (used) return invalid("nonce_already_used");
  // An underfunded payer only buys us a reverted settle — reject it up front.
  const balance = await ctx.publicClient.readContract({
    address: ctx.usdg, abi: usdgAbi, functionName: "balanceOf", args: [from],
  });
  if (balance < value) return invalid("insufficient_balance");
  return { isValid: true, payer: from, to, value };
}

// Serialize on-chain facilitator broadcasts per settler account and deduplicate
// concurrent submissions for the same (from, nonce) authorization.
const settleQueues = new WeakMap();
const inflightAuths = new WeakMap();
function authLockSet(ctx) {
  let s = inflightAuths.get(ctx);
  if (!s) { s = new Set(); inflightAuths.set(ctx, s); }
  return s;
}
function serializeSettle(settler, fn) {
  const prev = settleQueues.get(settler) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  settleQueues.set(settler, next);
  return next;
}

/** Broadcast the authorization — any EOA can relay a valid EIP-3009
 *  signature; the settler's address must be in the gate's facilitator set
 *  for the resulting Transfer to tally. A throw means the relay itself
 *  failed (RPC, gas); { ok:false } means the tx mined but reverted — the
 *  caller keeps the hash for the report. */
export async function broadcastAuthorization(ctx, settler, auth, signature) {
  const { v, r, s } = hexToSignature(signature);
  return serializeSettle(settler, async () => {
    const hash = await settler.writeContract({
      address: ctx.usdg, abi: usdgAbi, functionName: "transferWithAuthorization",
      args: [getAddress(auth.from), getAddress(auth.to), BigInt(auth.value), BigInt(auth.validAfter), BigInt(auth.validBefore), auth.nonce, v, r, s],
    });
    const receipt = await ctx.publicClient.waitForTransactionReceipt({ hash, timeout: ctx.receiptTimeoutMs ?? 60_000 });
    const ok = receipt.status === "success" && parseEventLogs({ abi: transferEvent, logs: receipt.logs })
      .some((l) => l.address.toLowerCase() === ctx.usdg.toLowerCase() && l.args.from.toLowerCase() === auth.from.toLowerCase() && l.args.to.toLowerCase() === auth.to.toLowerCase() && l.args.value === BigInt(auth.value));
    return { txHash: hash, ok };
  });
}

/**
 * POST /settle — the self-serve payment: the payer signs a
 * TransferWithAuthorization, we broadcast it through the facilitator wallet
 * and hand back the txHash. The client then signs the feedback message over
 * that txHash and POSTs to /tally or /tally/private — the whole receipt
 * flow without waiting on anyone.
 * body: { authorization: {from,to,value,validAfter,validBefore,nonce}, signature }
 */
export async function handleSettle(ctx, body) {
  const settler = ctx.settler ?? ctx.audit?.settler;
  if (!settler) throw new GateError("SETTLE_NOT_ENABLED", "This gate has no facilitator wallet configured.", 501);
  const auth = body?.authorization;
  const signature = body?.signature;
  if (!auth || !isHex(signature)) throw new GateError("BAD_INPUT", "Send {authorization:{from,to,value,validAfter,validBefore,nonce}, signature}.", 400);
  let from, to, value;
  try {
    from = getAddress(auth.from); to = getAddress(auth.to); value = BigInt(auth.value);
  } catch { throw new GateError("BAD_INPUT", "Malformed authorization.", 400); }
  if (from === to) throw new GateError("SELF_PAYMENT", "A payer cannot settle to themselves.", 422);
  if (value <= 0n) throw new GateError("BAD_INPUT", "The amount must be positive.", 400);
  if (!isHex(auth.nonce) || auth.nonce.length !== 66) throw new GateError("BAD_INPUT", "Malformed authorization.", 400);
  const lockKey = `${from.toLowerCase()}:${auth.nonce.toLowerCase()}`;
  const locks = authLockSet(ctx);
  if (locks.has(lockKey)) throw new GateError("IN_PROGRESS", "This payment authorization is already being settled.", 409);
  locks.add(lockKey);
  try {
    const v = await verifyAuthorization(ctx, { authorization: auth, signature });
    if (!v.isValid) throw new GateError("BAD_PAYMENT", `Authorization rejected: ${v.invalidReason}.`, 422);
    const { txHash, ok } = await broadcastAuthorization(ctx, settler, auth, signature);
    if (!ok) throw new GateError("SETTLE_FAILED", "The settlement transaction reverted.", 502);
    return { txHash, payer: v.payer, to, amount: value.toString() };
  } finally {
    locks.delete(lockKey);
  }
}
