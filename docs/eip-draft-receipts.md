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

## Security considerations

- Verifier compromise is bounded by `threshold` — under it, no action.
- Dispute windows must gate slash execution (see `Policy.sol`), else a
  false slash is unrecoverable — a burned bond cannot un-burn.
- Sealed receipts don't weaken verification: the payment still must
  exist; only the payer's identity is committed.
