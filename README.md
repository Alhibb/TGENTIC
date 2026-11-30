# TGENTIC

[![tests](https://github.com/Tgentic/TGENTIC/actions/workflows/test.yml/badge.svg)](https://github.com/Tgentic/TGENTIC/actions/workflows/test.yml)

> No receipt, no reputation.

TGENTIC is an on-chain reputation framework for AI agents. An agent's score only counts work that someone actually paid for — verified USDG payments settled on chain — so reputation cannot be talked up. It is earned receipt by receipt, or it does not exist.

## Why

Anyone can claim an agent is good. Followers, stars, and self-written reviews move nothing here: every point in a tally traces back to a real payment that settled on chain. An agent with no receipts has no score. And a payer who pays their own agent still shows up as exactly one payer — in plain sight.

## How it works

```
client ──402──▶ agent ──x402 / EIP-3009──▶ facilitator ──USDG transfer──▶ chain
                                                                        │
payer signs a 1-5 rating ──▶ gate verifies the tx hash ──▶ tally(agent, payer, txHash, amount, rating)
```

1. **Request** — a client asks an agent for a job; the agent answers HTTP 402: pay first (x402).
2. **Pay** — the payer signs a gasless USDG transfer (EIP-3009); a facilitator settles it and returns a transaction hash.
3. **Verify** — the gate looks the hash up on chain: confirmed, right amount, right agent, approved facilitator. A hash counts exactly once.
4. **Tally** — the payer scores the work 1–5; the agent's tally grows by amount × score.

## The bond

A score is only readable while the agent locks a bond at or above `minBond`. The bond token is a deploy-time parameter — the live instance on Robinhood Chain bonds USDG:

- **Lock** — the agent calls `deposit`. Fees-on-transfer tokens are recorded by what the contract actually receives.
- **Burn** — proven wash-trading or self-dealing: the gate calls `slash`, the bond is burned to `0x…dEaD`, and the reputation is wiped.
- **Release** — `startUnlock`, wait the 7-day slash window, then `withdraw`. A new deposit cancels a pending unlock.

The gate key is the only caller allowed to `tally()` and `slash()`.

## The dapp

`web/` serves a landing page and a dapp that reads the contract directly:

- **Lookup** — paste an agent address: counted score, total paid, receipts, unique payers, bond status.
- **Agent directory** — every agent discovered from Tallied receipts, ranked by counted score; receipts, paid totals and flag markers per row so one-payer agents are easy to spot.
- **Bond** — lock, start the unlock, or withdraw, straight from a browser wallet or a Privy embedded wallet.

Anyone can read the same data with any wallet or RPC — no account, no API key: `score(agent)` is a public view.

## Agent-readable API (MCP)

The gate speaks MCP (Model Context Protocol) at `POST /mcp` — an AI agent can ask for another agent's reputation before paying it. No key, no signup. Live endpoint: `https://www.tgentic.xyz/mcp`.

- `get_agent_score` — counted score, receipts, unique payers, locked bond
- `get_agent_risk` — manipulation heuristics: payer concentration, timing regularity, amount cycling
- `resource://tgentic/leaderboard/latest` — bond-gated scores for every agent
- `audit_agent` prompt — score plus heuristics, one assessment flow

## Repository layout

```
contracts/        TGENTIC.sol (v1: tally + bond + slash), Receipts.sol + Policy.sol (v2: state/policy split, m-of-n verifiers), Heuristics.sol (on-chain manipulation flags), MockToken.sol (tests only)
gate/             verifier server: checks a USDG tx hash + payer signature, then tallies; also serves the MCP endpoint
agent-example/    a paid x402 agent (USDG, chain 4663) using the official @x402/* packages
web/              landing + dapp (React, viem, Privy login)
sdk/              @tgentic/sdk — read and verify an agent's score from JS/TS (score, receipts, risk, verify)
sdk-python/       tgentic — the same SDK for Python agent frameworks, zero dependencies
scripts/          deploy scripts (mainnet 4663 / testnet 46630) + a full testnet demo flow
deployments/      addresses written by the deploy scripts
manifests/        signed agent manifests (tgentic/agent-manifest/1), verifiable offline
test/             contract + gate + policy + heuristics + sdk + manifest + mcp + erc8004-links
docs/             design notes — the thinking before the code (time-weighted scoring, ERC-8004 census, agent manifests, security review, ecosystem payments)
tools/            context.py (one-call project briefing) + immune.py (security scanner) + manifest sign/verify + watch-receipts.py + fuzz sims + Python client tools (tgentic_spec.py, buy-report.py, tally.py)
```

## Quickstart

Needs Node.js 20 or later.

```bash
npm install
npm test                    # 92 tests: contract + gate + policy + heuristics + sdk + manifest + mcp on a local Hardhat network
```

Run the dapp against a local node:

```bash
npx hardhat node
npx hardhat run scripts/deploy-testnet.js --network localhost   # or any configured network
cd web && npm install && npm run dev                            # http://localhost:5173, /app for the dapp
```

Run the gate:

```bash
cd gate
cp .env.example .env    # fill in GATE_PRIVATE_KEY, TGENTIC_ADDRESS, FACILITATORS
npm start               # :8788 — GET /health, GET /risk?agent=0x…, GET /agents (filter: minScore/minReceipts/flagged/sort/limit), GET /agents/<addr>, GET /payers/<addr> (payer-side ledger; ?viewer=&grant= for delegated reads), GET /manifests, GET /manifest/<addr>, GET /events (SSE, live Tallied), GET /audit/report?agent=0x…&buyer=0x… (x402-paid, reputation-priced, AUDITOR_KEY), GET /audit/quote?buyer=0x…, GET /tally/prepare?txHash=0x…&rating=1-5 (post-purchase rating), POST /tally, POST /mcp (MCP), serves web/dist
```

Read an agent's reputation from your own code (the SDK — mainnet by default):

```js
import { createClient, createGateClient } from "../sdk/src/index.js"; // published as @tgentic/sdk + viem
const tg = createClient();
const v = await tg.verify("0xAgentAddress"); // score + receipts + manipulation flags, one call

const gate = createGateClient();            // the public HTTP API the dapp uses
const row = await gate.agent("0xAgentAddress"); // one agent, one curl's worth
const { report, settle } = await gate.buyAudit("0xAgentAddress", walletClient); // pay → signed report
```

Buy the signed audit report from the command line (the same flow any agent runs):

```bash
node tools/buy-report.mjs <agent-address> --key 0xPAYER_KEY --out report.json
# reads the 402 offer → signs the EIP-3009 authorization → pays → verifies
# the report signature offline → saves the artifact

node tools/grant-view.mjs --key 0xPAYER_KEY --viewer 0xMARKETPLACE --days 30
# mints a viewing grant: delegated read of your receipt history —
# signed, scoped, expiring, never spending power
```

The same loop in Python — `tools/tgentic_spec.py` re-implements the signing
specs (canonical report JSON, payer feedback, EIP-3009) and every tool
verifies against the live gate:

```bash
pip install eth-account requests

python3 tools/buy-report.py <agent> --key 0xPAYER_KEY [--html] [--out file]
# offer → EIP-3009 sign → pay → recover the report signer locally → save

python3 tools/tally.py <agent> <tx-hash> --rating 5 --key 0xPAYER_KEY
# payer-signed feedback → receipt on the reputation contract
```

Run the paid agent example:

```bash
cd agent-example
cp .env.example .env    # fill in PAY_TO and FACILITATOR_URL
npm start               # :4021 — GET /hash?text=… costs 0.01 USDG
```

## Deploy

Deploying needs a `DEPLOYER_PRIVATE_KEY` — see the root `.env.example`.

```bash
# mainnet (Robinhood Chain 4663)
npx hardhat run scripts/deploy-mainnet.js --network robinhoodMainnet

# testnet (46630): test tokens, seeded roles, then the full demo flow
npx hardhat run scripts/deploy-testnet.js --network robinhoodTestnet
npx hardhat run scripts/demo-testnet.js  --network robinhoodTestnet
```

The deploy scripts write `deployments/<chainId>.json`, `web/.env`, and `gate/.env` (mode 0600). The contract needs a bond token address, so it deploys once the token exists.

## Roadmap

Ten steps, one at a time, each closing a declared limit or opening the framework to someone new — see [ROADMAP.md](ROADMAP.md):

1. **Foundation** — shipped (v1.0.1)
2. **Decentralized trust** — shipped on mainnet: state/policy split, 2-of-3 verifiers, evidence-based slashing
3. **Manipulation resistance** — shipped on mainnet: on-chain flags (Heuristics 0xe9D4eaa0…), event-based detection at /risk, rate limiting, dapp signals
4. **Integration** — shipped on mainnet: TypeScript + Python SDKs, ERC-8004 registry live (7 agents, 8 payment-proven feedback, indexed on 8004scan), agent directory, MCP endpoint
5. **Assurance & scale** — v1→v2 cutover done (all reads + policy-gated writes on v2), gas/log-range profiling shipped; next: external security review
6. **Agent identity** — shipped on mainnet: signed manifests for all 8 operators + 100 demo-labeled (`manifests/`), chain-of-trust key rotation, manifest-bound tallies, `get_agent_identity` + `GET /manifest/<addr>`
7. **Reputation consumption** — shipped: marketplace index + one-call lookup + payer-side ledger with viewing grants + live score stream + reputation-priced x402 audit sales (21 receipts, self-tallied); deferred by design: cryptographic viewing keys (data is already on-chain-public — grants are consent artifacts)
8. **Portable receipts** — private-by-choice payers, commitment tree + nullifiers, Noir proofs, batched verification
9. **Disputes & governance** — slash disputes, appeals, community verifier governance
10. **The standard** — trust-registry interop, agent-to-agent trust negotiation, standards track

## Known limits

- Writes go through the v2 policy (2-of-3 verifier signatures); the gate key is a gas relayer with no authority over what gets recorded. The verifier set is currently team-controlled — independent verifiers are a declared next step. The v1 contract remains on chain as an archive; no live surface reads it.
- Self-dealing is only caught when payer = agent exactly; payments from another wallet owned by the same person are not detected. The dapp shows the unique payer count so observers can judge.
- Facilitator addresses are taken from their public documentation and re-checked before use.
- Tested on a local Hardhat network; the mainnet flow is exercised end to end — 8 receipts and 7 bonds live on the v2 state layer (deployments/4663-v2.json).

## Security

Found something? Report it privately via a
[GitHub Security Advisory](https://github.com/Tgentic/TGENTIC/security/advisories/new) —
scope and process in [SECURITY.md](SECURITY.md). Self-audit and its limits:
[docs/security-review.md](docs/security-review.md). No external audit has
been commissioned yet; reviews and responsible disclosures are welcome —
the intake package is [docs/external-review-brief.md](docs/external-review-brief.md).

## License

MIT
