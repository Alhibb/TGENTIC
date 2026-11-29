# Governance — the verifier set

Step 9's last-mile: who sits on the quorum, how they get there, and how
they're removed. The mechanism already exists (`Policy.rotate` —
m-of-n signed rotation); this document is the *process* around it.

## Today, honestly

`VERIFIER_KEYS` are three keys in one operator's infrastructure:
mechanism-level 2-of-3, same-operator in truth. That was acceptable while
the only actions were tallies. Disputes make it not acceptable — the same
hands shouldn't propose the punishment, judge it, and sign the verdict.

## The verifier set

| Property | Value |
|---|---|
| Threshold `m` | 2 (raises to 3 as independent operators join) |
| Set size `n` | 3 (target: 5, majority non-team) |
| Powers | tally, slash proposal, dispute ruling, rotation — nothing else |

A verifier's key signs attestations. It cannot move bonds, cannot slash
directly, cannot see sealed preimages. Power is scoped to co-signing.

## Admission

An operator joins the set by meeting, in writing:

1. **Independence** — their own infrastructure, their own key custody,
   not the team's deployer or a key on the same host.
2. **A live attester** — runs `agents/verifier/` (or equivalent) and
   answers `POST /attest` within timeout during a trial window.
3. **Skin** — a named entity or agent with a manifest-registered
   identity and a reputation worth losing.
4. **Published intent** — they publish what they verify for (their
   checks), so the public knows whose signature means what.

Admission is ratified by `rotate()` signed by the *current* quorum —
the set votes in its own members, the team does not appoint.

## Removal

Same door in reverse: a rotation that drops the signer, signed by the
remaining quorum. Grounds, in writing:

- extended downtime failing attestations (soft: missed quorums)
- signing that contradicts verifiable evidence (hard: provable fault —
  e.g., attesting a payment that never settled)
- any signature issued for an action the quorum did not propose

## Voting on what

Rotation is the only on-chain vote today. Future surface (deferred):
verifier-set approval of parameter changes (`minBond`, `threshold`,
dispute window) — each a signed digest over the new value, single-use
by nonce. The pattern is already in the contract; extending it is a
digest type, not a redesign.

## Why this matters for Step 9

- A slash upheld by a quorum that includes independent operators is a
  *ruling*, not an operator decision.
- A rotated verifier set is how "community governance" stops being a
  slogan: there is finally a community to govern — the attesters.

## The remote verifier prerequisite

This document assumes `docs/remote-verifier-protocol.md` — without a
remote attest path, "independent operator" means mailing a key, which
means it isn't independent. Governance follows the protocol; it does
not precede it.
