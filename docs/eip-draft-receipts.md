---
eip: <to-be-assigned>
title: Payment-Attested Agent Reputation Receipts
description: A receipt primitive binding a settled payment and a payer rating to an on-chain record, attested by a verifier quorum
author: TGENTIC (@Tgentic)
discussions-to: <ethereum-magicians thread — created at submission>
status: Draft
type: Standards Track
category: ERC
created: 2026-11-30
requires: 191
---

# Draft EIP — Payment-Attested Agent Reputation Receipts

Status: **draft for discussion** — the shape an ERC would take, written
to be implementable by anyone, not just this deployment.

## Abstract

A standard for on-chain agent reputation receipts: a record that a
payer settled a real payment and rated the recipient, attested by a
quorum of verifiers. The receipt is the primitive; scores, flags, and
disputes are derivations anyone can compute.

## Motivation

Agent reputation today is either (a) self-reported, (b) held by the
platform that issued it, or (c) inferred from unrelated signals. None
is verifiable by a third party. A payment-attested receipt binds the
only honest signal — did someone pay and rate — to a public record that
cannot be forged without forging the payment itself.

## Specification

### Receipt

```solidity
struct Receipt {
    address agent;      // the rated agent
    address payer;      // who paid and rated
    bytes32 paymentRef; // the settlement's transaction hash (or ref)
    uint256 amount;     // units paid (asset-denominated)
    uint8   rating;     // 1–5
}
```

### Receipt registry

```solidity
function tally(Receipt calldata r) external;
event Tallied(address indexed agent, address indexed payer,
              bytes32 indexed paymentRef, uint256 amount, uint8 rating);
```

### Quorum attestation

A receipt is submitted by anyone but valid only with `threshold`
verifier signatures over:

```
digest = keccak256(DOMAIN ‖ "tally" ‖ chainId ‖ registry ‖
                   agent ‖ payer ‖ paymentRef ‖ amount ‖ rating)
```

where `DOMAIN` is a per-registry constant — cross-registry replay is
structurally impossible because `registry` is in the digest.

### Sealed-commitment option

A privacy variant records `(agent, commitment, nullifier, paymentRef)`
instead of `payer`. The commitment hides the payer behind a hash; the
nullifier prevents double-counting the same payment across both
surfaces. Score derivations treat sealed receipts identically.

### Verification algorithm

For a verifier evaluating a claimed receipt:

1. `getLogs(Tallied, agent=…)` — enumerate the agent's history.
2. For each: independently confirm `paymentRef` is a real settlement —
   a token transfer on `chainId` matching `(payer → agent, amount)`.
3. Recompute the digest; confirm ≥ `threshold` valid verifier sigs.
4. Recompute the score derivations. Do not trust a hosted score.

## Derivations (non-normative but recommended)

- `score(agent)` — time-weighted sum over receipts.
- `flags` — heuristic signals (wash-trading, burst timing, sybil) computed
  from the receipt stream. Flags are informational, never a verdict.
- `bond` — staked collateral securing the identity; slashed on a
  quorum-signed, dispute-windowed ruling.

## Rationale

- **Quorum, not single gate**: a single attester is a trust bottleneck;
  m-of-n distributes it and survives compromise of one key.
- **`chainId` + `registry` in the digest**: replay across chains or
  registries is a byte-level impossibility, not a rule.
- **Payment-attested, not self-attested**: the receipt exists because a
  payment settled — the only claim that costs something to fake.

## Backwards compatibility

None required — this is a new primitive. Bridges to ERC-8004
(`giveFeedback`) are adapters, not requirements.

## Test cases

The reference test battery (see `test/policy.js` and `test/gate.js`):

- a tally with `threshold` valid signatures lands; `threshold - 1`
  signatures revert (`NotEnoughSigners`)
- the same `paymentRef` cannot be tallied twice (`AlreadyTallied`)
- signatures must be strictly ascending by recovered signer — duplicates
  revert (`DuplicateSigner`)
- a signature over a different `agent`, `amount`, `rating`, `chainId`, or
  registry does not verify — the digest binds all of them
- a wrong-chain signature fails even when every other field matches
- dispute flow: propose → window → finalize; a cancelled proposal can
  never execute; a non-agent cannot open a dispute

## Reference implementation

- `contracts/Receipts.sol` — the state layer (receipt store, `used`
  payment references, bond gating)
- `contracts/Policy.sol` — the attestation layer (quorum digests,
  slash proposals, dispute window, rulings)
- `contracts/PrivateReceipts.sol` — the sealed-commitment sibling
  (commitment + nullifier instead of payer)
- `gate/` — the reference relayer collecting quorum signatures over
  chain-computed digests
- `sdk/` and `sdk-python/` — client implementations of the verification
  algorithm

## Copyright

Copyright and related rights waived via [CC0](../LICENSE).

---

## Appendix — submission package

This section is not part of the EIP text. It is the execution checklist
for `10.3b`: the draft is submission-ready; what remains is the
submission itself and recording the link below.

**Submission:** _pending_

### Step 1 — Ethereum Magicians thread

Post to `ethereum-magicians.org` in category **EIPs → Draft EIPs**.
Title: `ERC: Payment-Attested Agent Reputation Receipts`.
Body (ready to paste):

> A receipt primitive binding a settled payment and a payer rating to
> an on-chain record, attested by a verifier quorum.
>
> Today, agent reputation is either self-reported or platform-locked.
> We propose receipts: an agent's score is the aggregation of records
> where each record required (a) a real, chain-verified payment and
> (b) a payer rating inside the attestation digest — nothing can be
> asserted that the money didn't back.
>
> The spec covers the receipt fields, an EIP-191 quorum digest over
> chain-computed values, a sealed-commitment sibling (commitment +
> nullifier instead of payer, for payers who want privacy without
> weakening verification), and the verification algorithm any third
> party can run.
>
> Reference implementation live on Robinhood Chain (4663):
> github.com/Tgentic/TGENTIC — full draft in
> docs/eip-draft-receipts.md. Feedback welcome on the quorum-threshold
> shape and whether the sealed variant belongs in the same ERC or a
> companion.

After posting, paste the thread URL into `discussions-to:` in the
preamble and into **Submission** above.

### Step 2 — ethereum/EIPs PR

Wait ~1–2 weeks for thread feedback, then:

1. Fork `ethereum/EIPs`, copy this document's body into
   `EIPS/eip-<assigned>.md` (editors assign the number; keep
   `eip: <to-be-assigned>` until asked).
2. Preamble fixes required by eipw: `author` in `Name (@handle)` form
   (already), `discussions-to` pointing at the Magicians thread.
3. Run `eipw` locally if available; CI will lint regardless.
4. PR title: `Add EIP-<n>: Payment-Attested Agent Reputation Receipts`.
5. Record the PR URL in **Submission** above.
