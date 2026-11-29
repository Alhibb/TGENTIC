# Step 8 — Portable receipts: design spec (draft)

> Public by default, private by choice. The receipt stays provable;
> the payer can stay hidden — without breaking what the tally counts.

Status: design draft. Nothing here is deployed. Open questions are marked
OPEN — this document is honest about what is decided and what is not.

## 1. What changes and what does not

A TGENTIC receipt today is a fully public triple: `payer → agent, amount,
rating`, verified against a real settled payment. That stays the default —
transparency is the product.

Step 8 adds an *optional* private form of the same receipt:

- The receipt still counts toward `reputation`, `receipts`, and `payers`
  exactly as today — same tally semantics, same score math.
- What the public can no longer see is **which payer** produced it.
- What stays publicly verifiable: that a real, unique, authorized payer
  produced it — not a duplicate, not a fabrication.

Non-goals (explicit): anonymous agents, hidden amounts, hidden ratings,
reputation trading. Only the *payer identity* becomes sealable.

## 2. The two primitives

```
commitment = H(payer, agent, amount, rating, salt)   // the sealed envelope
nullifier  = H(payerSecret, agent)                   // the dedup key
```

**Commitment.** The receipt is stored on-chain as a hash, not a tuple.
`payer`, `amount`, `rating`, and `salt` never appear publicly. The
commitment is inserted into an incremental Merkle tree; the contract
stores only the root. Anyone holding (preimage, Merkle path) can prove
membership to anyone else — off-chain, no RPC. That is the "portable"
half: a receipt you can carry in JSON and verify anywhere.

**Nullifier — the part that makes unique-payer counting survive.**
`payers[agent]` must keep meaning "distinct payers". If payers are hidden,
a naive design lets one hidden payer pose as fifty. The nullifier is
deterministic per (payer, agent) pair:

- First private receipt from payer P to agent A emits nullifier N =
  H(secret_P, A). Contract records N, increments `payers[A]`.
- A second private receipt P→A produces the same N — already seen, so
  `receipts[A]` and `reputation[A]` grow but `payers[A]` does not.
  Repeat business counts as repeat business, exactly like the public set.
- A different payer produces a different N — counts as new.

So the Sybil property survives hidden payers: one client can never look
like many. Anti-replay lives on the *commitment* — `usedCommitments`
rejects a resubmitted receipt; the nullifier set deliberately cannot do
that job, because a repeat client legitimately reuses the same one.

## 3. Two phases, honestly scoped

The m-of-n policy quorum already verifies every payment off-chain before
signing a tally. That lets privacy land in two stages instead of one.

### Phase A — hidden from the public, visible to the quorum

Flow: payer submits (commitment, nullifier, payment proof) privately to
the gate → quorum verifies the real payment as today → signed
`submitPrivateTally(agent, commitment, nullifier, amount, rating)` →
contract inserts commitment into the tree, marks nullifier, updates
counts.

Payer is hidden from every public observer; only the quorum sees the
payment link. This is the business need (client list stays confidential)
with **no new cryptography** — the trust assumption is the same quorum
that already gates every write today.

### Phase B — hidden from everyone, including the quorum

The payer submits a ZK proof instead of revealing the payment:

```
Public inputs:  commitment, nullifier, agent, amount, rating,
                settlementRoot (committed set of settled payments)
Private inputs: payer key, payment preimage, Merkle path, salt

Circuit proves:
  1. commitment  = H(payer, agent, amount, rating, salt)
  2. nullifier   = H(secret(payer), agent)
  3. payment ∈ settlementRoot   (a real settle happened, without showing it)
  4. payer ≠ agent              (self-payment still banned)
```

The quorum verifies the proof on-chain (or off-chain then signs) without
learning the payer. Stack per the roadmap: **Noir + Barretenberg** —
MIT/Apache, universal SRS, no per-circuit trusted setup. Batched proofs
amortize verification across many receipts.

Phase B also adds the relayer: the tally submission itself must not leak
the payer via `msg.sender` — a relayer submits, fee paid from the
commitment or by the agent.

## 4. Contract surface (v3 sketch — not deployed)

```solidity
// sibling contract (decided, §6) — contracts/PrivateReceipts.sol
mapping(bytes32 => bool) public usedNullifier;
mapping(bytes32 => bool) public usedCommitment;
bytes32 public portableRoot;             // incremental Merkle root
mapping(bytes32 => bool) public knownRoot; // every historical root stays verifiable
uint32  public leafCount;

function tallyPrivate(
    address agent,
    bytes32 commitment,
    bytes32 nullifier,
    uint256 amount,
    uint8   rating
) external onlyPolicy;                    // Phase A: quorum sigs off-chain
```

`reputation[agent] += amount * rating`; `receipts[agent]++`;
`if (!usedNullifier[n]) { usedNullifier[n]=true; payers[agent]++; }` —
the same three counters the public path updates. Flags and heuristics
read them unchanged. (A private-heavy agent reads as concentrated history
— the honest flag, since payers can't be enumerated.)

## 5. What a portable receipt looks like off-chain

```json
{
  "type": "tgentic/receipt-proof/1",
  "agent": "0x…", "amount": "10000", "rating": 5,
  "commitment": "0x…", "salt": "0x…",
  "merklePath": ["0x…", "0x…"],
  "root": "0x…", "rootBlock": 123456789
}
```

Verifier checks `H(preimage) == commitment`, walks the path to `root`,
and confirms `root` equals the on-chain root at `rootBlock` (one pinned
lookup — or a root checkpoint the agent carries). No gate, no RPC scan.

## 6. OPEN questions — decided later, not hand-waved

- **Sibling contract vs in-place Receipts v3.** Decided: sibling —
  `contracts/PrivateReceipts.sol` exists with tests; the audited v2
  stays untouched. `score(agent)` there already composes both layers
  (public reputation + private, under the same bond gate).
- **Settlement root for Phase B.** Who commits the settled-payment set —
  the facilitator, the quorum, a light-client-style accumulator? This is
  the hardest remaining design piece; Phase A does not need it.
- **Hash function.** Poseidon for in-circuit (Noir-native, cheap);
  keccak for any off-chain-only path. The commitment scheme must pick
  before circuits are written — switching later invalidates all
  commitments.
- **Selective disclosure (research item).** Proving receipt existence
  without revealing amount/rating — a second commitment layer or range
  proofs. Open.
- **Flags semantics.** `single-payer`/`repeat-heavy` can't enumerate
  hidden payers — a private-heavy agent should carry an explicit
  `private-set` marker rather than silently evade heuristics.

## 7. What Phase A deliberately does NOT claim

- The quorum can link payer → payment privately. That is documented, not
  hidden — Phase B is the answer to it.
- A private agent's payer diversity is unverifiable *in detail* to the
  public — only the count is provable via nullifiers. That is the honest
  privacy/verifiability trade: **counts provable, identities sealed.**
