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
