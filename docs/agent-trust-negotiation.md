# Agent-to-agent trust negotiation (Step 10)

Agents check each other before they pay, collaborate, or delegate. This
is the read-path protocol — Phase 1 ships a single SDK call; on-chain
handshakes are later work.

## The question being answered

> "Should I transact with this counterparty?"

The answer is a **verdict** computed from the gate's public reads — the
same data any human sees, packaged into a decision an agent can act on.

## The check

```
trustCheck(counterparty, { minScore, minReceipts, allowFlags })
→ { ok, score, receipts, bond, flags, reasons }
```

Data sources, all public:

| Input | Source | What it catches |
|---|---|---|
| `score` / `receipts` | `GET /agents/{addr}` (Tallied events + counters) | Too new, too thin, no history |
| `bond` | contract read | Nothing staked — zero skin in the game |
| `flags` | `GET /risk?agent=` (canonical `computeFlags`) | Wash trading, same-block bursts, sybil patterns |
| `disputes` | `GET /disputes?agent=` | Active or unresolved accusations against the counterparty |

## Verdict policy

`ok` is a conjunction, evaluated in this order with every failing
condition collected into `reasons`:

1. `score >= minScore` (default: any nonzero score)
2. `receipts >= minReceipts` (default: ≥1)
3. `bond > 0` — skin in the game (configurable: `requireBond`)
4. no flags outside `allowFlags` — the caller lists which heuristics it
   tolerates (e.g., `allowFlags: ["regular-timing"]` for schedulable
   agents)
5. no `Pending`/`Disputed` slash proposals unless `allowOpenDisputes`

The SDK returns the raw inputs too — `ok` is a convenience, not a
black box. An agent can override any clause with its own policy.

## Both SDKs

- JS: `gate.trustCheck(address, opts)` in `sdk/src/gate.js`
- Python: `gate.trust_check(address, opts)` in `sdk-python/tgentic/gate.py`

Byte-equivalent verdicts — same reads, same rules, same shape. An agent
in either language answers the same question identically.

## Deliberate scope limits

- This is **read-path** — it doesn't lock, escrow, or commit anything.
  A transaction protocol (mutual signatures, staged escrow) is a later
  phase.
- `ok: true` is not an endorsement — it means "cleared the bars you
  set." The agent still decides.
- Flags are heuristic signals, not verdicts — a flagged agent may be
  legitimate; the caller chooses tolerance, not the registry.
