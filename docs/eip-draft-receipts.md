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
