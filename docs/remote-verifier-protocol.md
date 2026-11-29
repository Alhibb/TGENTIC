# Remote verifier protocol — `POST /attest`

Step 9's governance enabler: a verifier that isn't a key in the gate's
process. Today `VERIFIER_KEYS` are mechanism-level 2-of-3 but same-operator
in truth. A remote verifier runs its own infrastructure, holds its own
key, and co-attests over HTTP — the key never leaves their hands.

## Roles

- **Gate (requester)** — has an action needing `threshold` signatures
  (tally, slash proposal, rotation, dispute ruling). Collects local and
  remote signatures, submits once the count is met.
- **Remote verifier (attester)** — a service exposing `POST /attest`. It
  receives the digest *and the evidence behind it*, verifies
  independently, and returns a signature or a refusal.

## The request

```json
POST /attest
{
  "version": 1,
  "digest": "0x…32B",
  "context": {
    "action": "tally",
    "chainId": 4663,
    "policy": "0x…",
    "agent": "0x…",
    "txHash": "0x…",
    "amount": "100000000",
    "rating": 4,
    "evidence": { "paymentProof": "0x…", "reason": "…", "evidenceHash": "0x…" }
  }
}
```

- `digest` — the exact EIP-191-bound hash the contract expects
  (`tallyDigest`/`proposalDigest`/`resolutionDigest`/`rotationDigest`).
- `context` — **the evidence, not just the digest.** A remote signer
  that can't independently check is a blind signer — worse than no
  verifier, because it adds a signature without adding scrutiny.

## The response

```json
{ "signer": "0x…", "signature": "0x…65B" }
```

or a refusal:

```json
{ "refused": true, "reason": "payment_mismatch|stale_window|policy_changed|…" }
```

The gate treats refusal as a missing signature, not an error — the
collect step moves on to the next configured signer.

## Independent verification (required)

An attester MUST re-derive confidence from `context`, not trust it:

- `tally` → read `txHash` on `chainId` via its own RPC: the transfer
  exists, `to` = agent, amount matches, not already tallied.
- `slashProposal`/`resolveDispute` → the evidence hash resolves to a
  published doc the operator reviewed; timing windows hold.
- `rotate` → the new set is the one the operator agreed to join.

`agents/verifier/` is the reference implementation: env `VERIFIER_KEY`
+ `RPC_URL`, performs the checks above, returns refusal on mismatch.

## Security rules

- **No blind signing, ever.** An attester without `context` refuses.
- **Timeouts are consensus-critical.** The gate waits `ATTEST_TIMEOUT_MS`
  (default 5s) then counts the signer absent — a slow verifier can't
  stall a quorum.
- **Signatures are single-use by construction** — action nonces live in
  every digest, so a captured response can't be replayed.
- **The remote signer set is the same on-chain set.** `isVerifier` on
  the Policy decides authority — the protocol changes *where* keys live,
  not *who* decides.

## Failure model

| Failure | Behavior |
|---|---|
| Remote down | counted absent; quorum proceeds with remaining signers |
| Refusal | same — a refuse is a no-vote, not a veto |
| Wrong signature | contract rejects on submit — the gate detects mismatch early by recovering locally |
| Byzantine quorum | unchanged — `threshold` still governs; remote signers add operators, not power |
