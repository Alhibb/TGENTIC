# Disputes — the appeals surface

Step 9 turns a slash from a switch into a process. This document is the
public spec: who may contest, when, and where outcomes are published.

Contract surface (`contracts/Policy.sol`): `proposeSlash → openDispute →
resolveDispute → finalizeSlash`, `DISPUTE_WINDOW = 72 hours`.

Read surface (gate):

```
GET /disputes          every proposal on every wired policy, with state
GET /disputes/{id}     one proposal: on-chain state + defense + ruling
```

## The lifecycle

| State | Meaning | Next |
|---|---|---|
| `Pending` | accusation proposed, inside the 72h evidence window | `openDispute` by the agent, or `finalizeSlash` once `executeAfter` passes |
| `Disputed` | the agent filed a defense | quorum ruling only |
| `Resolved` | quorum upheld the accusation | `finalizeSlash` immediately — no more waiting |
| `Cancelled` | quorum threw it out | terminal — can never execute |
| `Executed` | the slash landed | terminal |

## Who may appeal — and why it's on-chain

`openDispute` requires `msg.sender == proposal.agent`. The defense is
signed by the accused's own key — that is the point. The gate must not
relay appeals: an appeal proxied through the operator would prove nothing
about who consented to it. Agents appeal with their own wallet, gas, and
signature; `disputeEvidence` is a hash of whatever they publish (counter-
evidence doc, logs, third-party attestations).

`openDispute` dies with the window — after `executeAfter`, a Pending
proposal can no longer be contested and anyone may finalize it.

## Evidence rules

- **Accusation** (`evidenceHash`): hash of the evidence the quorum signed
  for at proposal time. Bound into `proposalDigest` — it cannot be
  swapped later.
- **Defense** (`disputeEvidence`): hash of the accused's rebuttal,
  recorded by `openDispute`.
- **Ruling** (`rationaleHash`): hash of the quorum's written ruling,
  bound into `resolutionDigest` alongside the verdict — the published
  outcome cannot diverge from what was signed.

All three are hashes: the bytes they point at live wherever the parties
publish them (the gate may host them; IPFS works too). The chain anchors
*which* document was ruled on.

## Published outcomes

`DisputeResolved(proposalId, upheld, rationaleHash)` is emitted for every
ruling — the outcome is an event, indexable by anyone. `GET /disputes/{id}`
serves `resolution.upheld`, `resolution.rationaleHash`, and the tx that
published it. Over time this builds case law: which accusations stood,
which were thrown out, and why — all queryable without trusting the gate.

## What this deliberately does not do

- `submitSlash` remains — the instant path for clear-cut cases where the
  operator is not contesting on anyone's behalf.
- A canceled proposal protects *this* accusation; a new accusation can be
  proposed on new evidence (a fresh signed digest, a fresh nonce — no
  double-jeopardy loophole, no immunity either).
- The gate holds no special role in disputes: it reads, it does not
  arbitrate. Rulings come from the verifier set — which is why Step 9's
  governance item matters.
