# Multi-chain receipt verification — design note (pre-implementation)

EXP-B (`tools/exp-multichain.js`) showed one payment `txHash` accepted by
two independent deployments: `used[txHash]` is per-contract state, so an
aggregated cross-chain view counts the same payment twice. This note
defines what "multi-chain" has to mean before any code ships.

## What is already bound today (verified in `gate/src/core.js`)

- **Payer signature binds chain**: `feedbackMessage` includes
  `chain: ${chainId}` — a signature for chain 4663 cannot be replayed to
  a gate on another chain.
- **Payment verification binds chain**: `verifyPayment` reads the tx via
  `ctx.publicClient`, which is constructed for exactly one `chainId`
  (`makeClients`). A tx that does not exist on that chain returns
  `TX_NOT_FOUND`.
- **`used[]` is per-contract**: each chain's deployment has its own
  mapping, so replay *within* one chain is already impossible.

## The residual gap

A transaction hash is only unique *within* a chain. If a facilitator's
settlement transaction is broadcast without an EIP-155 chain ID (or the
same signed payload is valid on two chains), the **same txHash can exist
on two chains**. Each chain-local gate would then verify "a" payment and
record the same `txHash` — and any cross-chain aggregator double-counts
reputation. The contract cannot fix this alone: `used[]` keys are
chain-local by construction.

## Design layers (in order of cheapness)

### L1 — Gate-side chain check (recommended first step, ~5 lines)

In `verifyPayment`, after `getTransaction`, assert
`tx.chainId === ctx.chainId` (note: `viem`'s `getTransaction` returns
`tx.chainId` as a JS `number`, not a `bigint`, so comparing against
`BigInt(ctx.chainId)` with `===` would always fail; type-2/EIP-1559 and
EIP-155 txs carry a numeric `chainId`, while legacy unprotected txs have
`chainId: undefined` → reject). This makes
the *same raw transaction* unusable on a second chain: its hash may
collide, but the gate refuses it because the tx itself declares another
chain. Cost: one field comparison. Covers the realistic replay vector.

### L2 — Receipt records carry chainId

`Tallied` events and SDK receipt objects gain a `chainId` field (the
contract knows `block.chainid`; for v1 this means a new event field or a
v3 redeploy — decision point). SDKs already expose `chain.id` on their
client; aggregators should key dedup by `(chainId, txHash)`, not
`txHash` alone. Needed before ANY cross-chain leaderboard exists.

### L3 — Multi-chain gate topology

One gate instance per chain (each with its own RPC, `chainId`,
contract address, facilitator set). A single "global" gate must never
verify a payment on chain A and tally on chain B — `makeClients`
already prevents this structurally; keep it that way. Facilitator sets
may differ per chain; reputation portability across chains is a
*product* decision (Step 7+), not a gate decision.

## Explicit non-goals for now

- No contract redeploy for chainId-in-event until L1 proves
  insufficient or aggregation is actually requested.
- No cross-chain reputation merging — that is a policy question
  (should a score on chain A count on chain B?), deferred to Step 7.

## Verification plan when implemented

- Hardhat: two chains, facilitator tx without/with wrong chainId →
  gate rejects; same hash on both → only the matching chain accepts.
- `tools/exp-multichain.js` extended: assert the L1 check blocks the
  double-count scenario end-to-end.

## Live decision — Base mainnet (8453), Step 10.4

The design layers above hold; this section records what changed when the
theory met a real chain.

### Payment asset: USDC, not a wrapper

On 4663 the payment asset is USDG (Robinhood-native). On Base the decision
is **USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`** — and the reason
is structural, not cosmetic: USDC implements **native EIP-3009**, so
`transferWithAuthorization` works unwrapped and the gate's existing
`verifyPayment` path needs zero code changes — the change is config-shaped
(`USDG_ADDRESS` env), the decision is not. Alternatives considered:
EURC (thin liquidity), a wrapped USDG bridge (adds a trust assumption the
receipts would then attest to — circular). Rejected.

### Deployment shape

`scripts/deploy-base-mainnet.js` deploys the **full stack** on chain 8453 —
unlike the 4663 private line (which bolted onto an existing v2), Base gets
Receipts + Policy + PrivateReceipts + private Policy in one shot, all
write-once wired and verified on-chain in-script. Bond token defaults to
USDC at the same 0.5-unit floor. One gate instance per chain per L3 —
the Base gate is a separate process with its own verifier set, never a
"global" gate.

### What the L1/L2 checks mean here

- L1 (gate asserts `tx.chainId === ctx.chainId`): covers a Base payment
  hash replayed to the 4663 gate and vice versa — the tx itself declares
  its chain.
- L2 (chainId in receipt records): stays deferred — `Tallied` on 8453 and
  4663 are separate event streams on separate contracts; any aggregator
  keys by `(chainId, txHash)` per the SDK field already exposed.

### Status

Script and network config (`baseMainnet` in `hardhat.config.js`) are in
the tree and the script was dry-run end-to-end on a local fork — 4
contracts, all write-once wiring verified in-script.
`deployments/8453-private.json` is written only by a real deploy — the
roadmap check stays pending until gas + key decisions land, which is
the honest state of the world.

### Execute (the only remaining step)

1. Fund the deployer `0x5e287bdcef1cE5855864F1a251C8a3853bfC6982` with
   ~0.0005 ETH on Base (bridge or CEX withdrawal — Base gas is a fraction
   of a cent per call; the buffer covers the full 4-contract stack).
2. `npx hardhat run scripts/deploy-base-mainnet.js --network baseMainnet`
   — the script aborts on any chain ≠ 8453, verifies every wire on-chain,
   and writes `deployments/8453-private.json`.
3. Optional: set `BASESCAN_API_KEY` for contract verification.
4. Point a second gate process at the printed env line — the Base gate
   is a separate instance with its own verifier set.
