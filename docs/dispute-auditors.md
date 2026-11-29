# Dispute auditors — read the evidence, control nothing

Step 9's viewing-key role: independent auditors who can inspect dispute
evidence — including sealed receipts — without gaining any power over
outcomes.

## The role

A dispute auditor reviews evidence in a slash dispute and publishes an
assessment. They are **not** the jury (the verifier set rules) and not
the accused's counsel (the agent defends itself). They are the court
reporters and expert witnesses the public can check.

## What they can see

Evidence for a dispute is layered:

| Layer | Access |
|---|---|
| Proposal metadata (agent, amount, evidenceHash, timeline) | Public — `GET /disputes/{id}` |
| Public receipts, payments, bond history | Public — already on-chain |
| Sealed (private) receipt counts that evidence may reference | **Grant-gated** — a viewing grant signed by the evidence owner |
| Gate-held evidence material | Grant-gated — issued by the gate for the specific dispute |

## The mechanism (existing substrate)

`gate/src/grants.js` already implements viewing grants — signed,
expiring, scope-bound delegations (`tgentic/view-grant/1`). A dispute
auditor's access is exactly this primitive with a defined scope:

- **Scope**: `dispute:{policyAddress}:{proposalId}` — read the evidence
  for one dispute, nothing else.
- **Issuer**: the evidence owner (the payer for their own receipts, the
  gate for material it holds, the agent for its own records).
- **Expiry**: short — auditors get days, not standing access.

## Registry

`DISPUTE_AUDITORS` (env, comma-separated addresses) lists addresses the
gate treats as registered dispute auditors. Registration is not
permission to see anything by itself — it marks who the ecosystem
recognizes as an auditor; each still needs a grant per dispute.

Admission criteria (v0, deliberately simple):

- A manifest-registered agent or a known ecosystem address
- No active unresolved accusation against them
- Named publicly — an auditor whose identity is unknown is just a leak

## Read the evidence, control nothing

Auditors cannot: vote, sign rulings, relay slashes, or hold verifier
keys. The grant verifies *for reading* — `verifyViewGrant` already
enforces that the capability grants no write path. If an auditor wants a
say in outcomes, the path is governance (Step 9.3), not the viewing key.
