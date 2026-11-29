# Megaplan — Steps 9 & 10

Every Step 9 (Disputes & governance) and Step 10 (The standard) item,
broken into implementable tasks with an automated check. Live status:

```
python3 tools/roadmap.py          # status table
python3 tools/roadmap.py --next   # first pending task + acceptance criteria
python3 tools/roadmap.py --full   # include slow checks (hardhat test, unittest)
```

The task list is embedded in `tools/roadmap.py` (single source of truth
for the checks); this doc carries the design rationale behind them.

**Done so far:** 23/29 verified by `tools/roadmap.py` (the 5 `skip` rows
are test-command checks that pass under `--full`). Shipped and in the
tree — the M1 slash-hardening prerequisite (deployed on v4:
`PrivateReceipts 0xa5cdFAF12B9F4bAf7801f66aC2a8aCA032f28689` /
`Policy 0x280eb13a842d9A0a1c34a84c17Ed4Ca67C4eAC47`); **all of Step 9's
source work**: two-phase disputes in Policy (`proposeSlash → 72h →
finalizeSlash`, agent-only `openDispute`, m-of-n `resolveDispute`), the
public `GET /disputes` docket + grant-gated `/disputes/{id}/evidence`
auditor read, the remote-verifier protocol + reference service
(`agents/verifier/`, `POST /attest`), gate-side `remoteSigner` with
refusal tolerance, and all spec docs; **most of Step 10**:
`/erc8004/feedback/{agent}/{payer}/{index}.json` with `proofOfPayment`,
the `agents/erc8004-bridge/` service (prepare-or-submit per the spec's
payer-signs constraint), the `external` getSummary block on agent reads,
`trustCheck` in both SDKs, the receipts EIP draft, and the Base deploy
script + asset decision (USDC 8453).

**Still pending:** `10.4c` — the actual Base mainnet deploy (real funds +
key decision, not automatable) — and the **v5 redeploy** that puts the
dispute flow on-chain (all Step-9 contract work is source-level until
then).

---

## Step 9 — Disputes & governance

### 9.1 Slash disputes — evidence window (72h)

**Design constraint that decides the architecture:** `Receipts.slash` is
`onlyPolicy` and `Receipts.policy` is write-once. A separate Disputes
contract could never execute a slash — so the two-phase flow lives in
**Policy itself**. This lands in the v4 bundle together with the M1
fixes already in the tree.

Two-phase slash:

```
proposeSlash(agent, amount, reason, evidenceHash, sigs)   → Pending
  · verifier-signed digest (nonce-bound like slashNonce)
  · does NOT execute — records proposedAt
openDispute(proposalId, evidenceHash)                     → Disputed
  · callable only by proposal.agent — the accused defends themselves
resolveDispute(proposalId, uphold, sigs)                  → executable | Cancelled
  · m-of-n decides after reviewing the defense
finalizeSlash(proposalId)                                 → executes
  · permissionless after DISPUTE_WINDOW (72h) && !disputed,
    or immediately once resolved-uphold
  · receipts.slash + privateReceipts.slashPrivate
```

Why proposals, not "slash then un-slash": `receipts.slash` is destructive
(bond → DEAD, reputation = 0) — you cannot un-burn a bond or un-wipe a
score. The window must gate *execution*, not undo it.

| Task | What | Check |
|---|---|---|
| 9.1a | `SlashProposal` + the four functions in Policy.sol | grep `proposeSlash` |
| 9.1b | Tests: propose→window→finalize; dispute→resolve-uphold; dispute→cancel; digest replay fails | `npx hardhat test test/policy.js` |
| 9.1c | Spec section in this doc + security-review.md note | grep in docs |

### 9.2 Appeals + published outcomes

- The binding appeal IS `openDispute` on-chain — the agent's own wallet
  calls it. The gate must not relay it: an appeal signed by the accused
  is the point.
- Gate read surface: `GET /disputes` (proposal list from
  `SlashProposed` events — same heuristics-style log scan as `/events`),
  `GET /disputes/{id}` (state, evidenceHash, resolution).
- Published outcome: `DisputeResolved(id, upheld, rationaleHash)` event;
  the endpoint serves the rationale doc the hash points at.

| Task | What | Check |
|---|---|---|
| 9.2a | `GET /disputes` + `GET /disputes/{id}` in server.js | grep `"/disputes"` |
| 9.2b | `docs/disputes.md` — appeal format, evidence rules, outcome publication | file exists |
| 9.2c | Tests for the endpoints + event indexing | `npx hardhat test test/gate.js` |

### 9.3 Community governance over the verifier set (the big item)

`rotate()` already rotates the set mechanism-complete — what's missing is
a way for a *remote* party to actually hold a key and co-attest. Today
`VERIFIER_KEYS` are three keys in one process: mechanism-level 2-of-3,
same-operator in truth.

The remote verifier protocol:

```
gate → POST /attest {digest, context{agent, txHash, amount, rating, evidence}}
remote verifier → verifies independently (its own RPC reads — payment
exists, amounts match, evidence holds) → {signer, signature} | refusal
gate → collects threshold sigs → submits
```

Security rule: `context` carries the *evidence*, not just the digest — a
remote signer that can't independently check is a blind signer, which is
worse than no verifier.

| Task | What | Check |
|---|---|---|
| 9.3a | `docs/remote-verifier-protocol.md` — the attest spec | file exists |
| 9.3b | `agents/verifier/` reference service — env key + RPC, independent checks before signing | file exists |
| 9.3c | Gate `ctx.signers`: `{type:"local"}` / `{type:"remote",url}` — sorted-sig assembly unchanged | grep `"remote"` in core.js |
| 9.3d | Governance doc — rotation criteria + verifier admission | grep in docs |
| 9.3e | Mock remote verifier in tests; timeout/refusal paths | `npx hardhat test test/gate.js` |

### 9.4 Viewing-key access for dispute auditors

Substrate already exists (`gate/src/grants.js` — sign/verify/decode).
Design: an auditor registry (`DISPUTE_AUDITORS` env or
`manifests/dispute-auditors.json`) lists authorized dispute-auditor
addresses; `GET /disputes/{id}/evidence` serves public parts freely and
sealed parts only behind a grant signed by the evidence owner (payer for
their own receipts; gate-held material behind a gate-issued grant).
Read the evidence, control nothing.

| Task | What | Check |
|---|---|---|
| 9.4a | Auditor registry + evidence endpoint honoring grants | grep `DISPUTE_AUDITORS` |
| 9.4b | Role doc — who auditors are, what they can see, expiry norms | grep in docs |
| 9.4c | Tests — grant-gated evidence access | `npx hardhat test test/gate.js` |

### 9.5 Slash insurance research

| Task | What | Check |
|---|---|---|
| 9.5a | `docs/slash-insurance.md` — pooled cover, mutual, slash-proceeds fund; open questions | file exists |

---

## Step 10 — The standard

### 10.1 Trust-registry interoperability

Direction A (bridge out, primary — design already verified in
`docs/erc-8004-integration.md`): a bridge service listens for `Tallied`
events and writes `giveFeedback` to the official ReputationRegistry
`0x8004BAa17C55a88189AE136b182e5fdA19dE9b63` on 4663 —
`value = rating × 20`, `tag1 = "starred"`, `tag2 = "x402-verified"`,
`feedbackURI` → a gate-served JSON file carrying
`proofOfPayment{from,to,chainId,txHash}` — the field the spec built for
this. Agent registration pattern exists (`web/_erc8004-bridge-state.json`).

Direction B (read-in, optional): `/agents/{a}` gains an `external` block
with the 8004 `getSummary` read — labeled unverified, never merged.

| Task | What | Check |
|---|---|---|
| 10.1a | `GET /erc8004/feedback/{txHash}.json` — proofOfPayment file | grep in server.js |
| 10.1b | `agents/erc8004-bridge/` service | file exists |
| 10.1c | Cadence/cost decision (gas per feedback — batch?) + runbook | grep in docs |
| 10.1d | Optional `external` block on agent reads | grep `"external"` in server.js |

### 10.2 Agent-to-agent trust negotiation

Agents check each other before paying or collaborating. Phase 1 is a
read-path primitive + spec; an on-chain handshake is later work.

| Task | What | Check |
|---|---|---|
| 10.2a | `docs/agent-trust-negotiation.md` — the check protocol | file exists |
| 10.2b | SDK `trustCheck(counterparty, {minScore, allowFlags})` → `{ok, score, flags, bond}` | grep in sdk/src/gate.js |
| 10.2c | Python SDK parity (`trust_check`) | grep in sdk-python |
| 10.2d | Tests — verdict math, flag policy | `npx hardhat test` + unittest |

### 10.3 Standards track

| Task | What | Check |
|---|---|---|
| 10.3a | `docs/eip-draft-receipts.md` — receipt fields, quorum attestation, sealed-commitment option, verification algorithm | file exists |
| 10.3b | EIP submitted — Ethereum Magicians thread or EIPS PR; done when the submission link is recorded in the doc | grep submission venue |

### 10.4 Second chain — Base mainnet (decided)

Contracts are chain-agnostic (`chainId` sits in every domain). Base is
the target: the largest agent ecosystem where the official ERC-8004
singletons already exist at the same vanity addresses — interop and the
second deploy reinforce each other.

**Open dependency flagged:** the payment asset. USDG exists on 4663; on
Base the likeliest choice is USDC (native EIP-3009). Everything in the
gate keys off `USDG_ADDRESS`/`ctx.usdg` as "the EIP-3009 asset", so the
change is config-shaped — but the decision itself needs care and is
marked open in the doc.

| Task | What | Check |
|---|---|---|
| 10.4a | `scripts/deploy-base-mainnet.js` — generalized deploy | file exists |
| 10.4b | Payment-asset decision + env template per chain | grep in docs |
| 10.4c | Deploy + live verify on Base | deployments/8453*.json exists |
| 10.4d | docs/multi-chain-design.md updated with the live line | grep `8453` |

Cross-chain replay is already bound: `feedbackMessage` carries
`chain: {chainId}`, `verifyPayment` reads the tx on exactly one chain,
`used[]` is per-contract — the residual gap documented in
`docs/multi-chain-design.md` (same txHash on two chains) applies to the
*aggregation* layer, which stays read-side.

---

## Execution order

1. **9.1** — dispute mechanics in Policy (foundation everything hangs on)
2. **9.2 + 9.4** — appeal surface + auditor viewing (small, builds on 9.1)
3. **9.3** — remote verifier protocol (big; unblocks real governance)
4. **9.5** — research doc (anytime)
5. **10.1** — 8004 bridge (visible ecosystem value)
6. **10.2** — trustCheck SDK (small)
7. **10.3** — EIP draft (anytime)
8. **10.4** — Base deploy (decision point: real mainnet action)
