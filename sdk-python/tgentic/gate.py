"""Payer-side helpers for the TGENTIC gate HTTP API.

The chain Client is read-only; the write surface lives behind POST endpoints.
This module shapes the exact messages those endpoints verify and posts them.
Signing stays with the caller — pass a hex signature from your own key.
Zero dependencies, like the rest of the SDK.
"""

import json
import urllib.request

from ._keccak import keccak256

DEFAULT_GATE = "https://www.tgentic.xyz"


def _checksum(addr):
    """EIP-55 mixed-case checksum — the gate compares signatures over it."""
    a = addr.lower()
    if a.startswith("0x"):
        a = a[2:]
    if len(a) != 40 or not all(c in "0123456789abcdef" for c in a):
        raise ValueError(f"Not an address: {addr}")
    h = keccak256(a.encode()).hex()
    return "0x" + "".join(
        c.upper() if c.isalpha() and int(h[i], 16) >= 8 else c
        for i, c in enumerate(a)
    )


def private_feedback_message(chain_id, agent, tx_hash, rating):
    """The exact string a private-tally opt-in commits to — the payer signs
    this to move their receipt into the sealed set. Mirrors the gate's
    privateFeedbackMessage in gate/src/core.js; keep in lockstep."""
    return (
        f"TGENTIC private feedback\nchain: {chain_id}\n"
        f"agent: {_checksum(agent)}\ntx: {tx_hash.lower()}\nrating: {rating}"
    )


def chain_id(gate_url=DEFAULT_GATE):
    """The chain the gate is bound to — needed to build the signed message."""
    with urllib.request.urlopen(gate_url.rstrip("/") + "/health", timeout=30) as r:
        return json.loads(r.read())["chainId"]


def tally_private(gate_url, agent, tx_hash, rating, signature):
    """POST /tally/private — the same payment, but the receipt lands sealed:
    a commitment in the Merkle tree, not a name on the ledger.
    signature: hex EIP-191 signature by the payer over private_feedback_message
    for this gate's chain_id. Returns the gate's answer — keep `commitment`
    and `salt`: they are the preimage half the payer carries to prove the
    receipt later."""
    body = json.dumps(
        {"agent": _checksum(agent), "txHash": tx_hash, "rating": rating,
         "signature": signature}
    ).encode()
    req = urllib.request.Request(
        gate_url.rstrip("/") + "/tally/private", data=body,
        headers={"Content-Type": "application/json",
                 "User-Agent": "tgentic-sdk/0.1"},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        try:
            detail = json.loads(e.read())
            msg = detail.get("message") or detail.get("error") or e.reason
        except Exception:
            msg = e.reason
        raise RuntimeError(f"gate {e.code}: {msg}") from None


def tally_prepare(gate_url, tx_hash, *, rating=None, agent=None):
    """GET /tally/prepare — the x402 post-purchase rating path. The settled
    payment tx already carries everything a receipt needs; this returns the
    exact message to sign (`message` when rating is given, else
    `messageTemplate`) plus the POST body. Sign `message` with the payer key
    and pass it to tally() to file the receipt."""
    qs = f"?txHash={tx_hash}"
    if rating is not None:
        qs += f"&rating={int(rating)}"
    if agent is not None:
        qs += f"&agent={_checksum(agent)}"
    return _get(gate_url, f"/tally/prepare{qs}")


def tally(gate_url, agent, tx_hash, rating, signature, manifest=None):
    """POST /tally — file the receipt on-chain. signature: hex EIP-191 by the
    payer over the feedback message (see tally_prepare's `message`). Pass the
    manifest from tally_prepare unchanged when present — it binds the receipt
    to the agent's registered identity."""
    body = json.dumps(
        {"agent": _checksum(agent), "txHash": tx_hash, "rating": rating,
         "signature": signature, **({"manifest": manifest} if manifest else {})}
    ).encode()
    req = urllib.request.Request(
        gate_url.rstrip("/") + "/tally", data=body,
        headers={"Content-Type": "application/json",
                 "User-Agent": "tgentic-sdk/0.1"},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        try:
            detail = json.loads(e.read())
            msg = detail.get("message") or detail.get("error") or e.reason
        except Exception:
            msg = e.reason
        raise RuntimeError(f"gate {e.code}: {msg}") from None


def _get(gate_url, path):
    """GET a gate endpoint, decode JSON, raise RuntimeError on HTTP errors."""
    req = urllib.request.Request(
        gate_url.rstrip("/") + path,
        headers={"User-Agent": "tgentic-sdk/0.1"},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        try:
            detail = json.loads(e.read())
            msg = detail.get("message") or detail.get("error") or e.reason
        except Exception:
            msg = e.reason
        raise RuntimeError(f"gate {e.code}: {msg}") from None


def trust_check(gate_url, agent, *, min_score=1, min_receipts=1,
                require_bond=True, allow_flags=(), allow_open_disputes=False):
    """Agent-to-agent trust negotiation (docs/agent-trust-negotiation.md):
    should I transact with this counterparty? A verdict from the public
    reads — the same data the dapp shows, packed into a decision.

    `ok` is a convenience, not a black box — every failing clause is in
    `reasons` and the raw inputs come back for a caller's own policy.
    Byte-equivalent to the JS SDK's trustCheck.
    """
    agent = _checksum(agent)
    row = _get(gate_url, f"/agents/{agent}")
    disputes_failed = False
    try:
        docket = _get(gate_url, f"/disputes?agent={agent}")
    except RuntimeError:
        disputes_failed = True
        docket = {"disputes": []}
    flags = row.get("flags") or []
    open_d = [d for d in docket.get("disputes", [])
              if d.get("state") in ("Pending", "Disputed", "Resolved")]
    reasons = []
    if int(row.get("score") or 0) < int(min_score):
        reasons.append(f"score {row.get('score') or 0} < {min_score}")
    if int(row.get("receipts") or 0) < int(min_receipts):
        reasons.append(f"receipts {row.get('receipts') or 0} < {min_receipts}")
    if require_bond and not int(row.get("bond") or 0) > 0:
        reasons.append("no bond on deposit")
    disallowed = [f for f in flags if f not in allow_flags]
    if disallowed:
        reasons.append("flags: " + ", ".join(disallowed))
    if disputes_failed and not allow_open_disputes:
        reasons.append("disputes check unavailable")
    if open_d and not allow_open_disputes:
        reasons.append(f"{len(open_d)} open dispute(s)")
    return {
        "ok": not reasons, "agent": agent,
        "score": row.get("score") or "0", "receipts": row.get("receipts") or "0",
        "payers": row.get("payers") or "0", "bond": row.get("bond") or "0",
        "flags": flags, "openDisputes": len(open_d), "reasons": reasons,
    }
