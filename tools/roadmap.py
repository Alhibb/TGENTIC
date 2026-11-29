#!/usr/bin/env python3
"""TGENTIC roadmap executor — Steps 9 & 10 as verifiable tasks.

Each megaplan task carries a mechanical check — a file existing, a grep
pattern in source, or a command that must exit 0 (tests). The tool runs
the checks against the working tree and reports what is actually done:
not what a checkbox claims, what the code proves.

Usage:
  python3 tools/roadmap.py            # status table (fast checks only)
  python3 tools/roadmap.py --auto     # every fast check, verdict per task
  python3 tools/roadmap.py --full     # also run command checks (hardhat, unittest)
  python3 tools/roadmap.py --next     # first pending task + acceptance criteria
  python3 tools/roadmap.py --task 9.3a
  python3 tools/roadmap.py --json

Exit 0 = every task done; 1 = pending work remains; 2 = usage error.
Stdlib only; run from anywhere — paths resolve against the repo root.
Megaplan doc: docs/roadmap-9-10-megaplan.md
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

TASKS = [
    # ---------------- Step 9 — Disputes & governance ----------------
    {
        "id": "9.0", "step": 9, "item": "Slash disputes",
        "title": "M1 hardening: signed reason, single-use nonce, private wipe",
        "what": "submitSlash binds keccak256(reason) into the digest, slashNonce makes each signed decision single-use, the private layer is wiped with the public side.",
        "files": ["contracts/Policy.sol", "test/policy.js"],
        "check": {"kind": "all", "of": [
            {"kind": "grep", "file": "contracts/Policy.sol", "pattern": "slashNonce"},
            {"kind": "grep", "file": "contracts/Policy.sol", "pattern": "slashPrivate"},
        ]},
        "accept": "deployed on the v4 private layer — replayed signatures and swapped reasons revert",
    },
    {
        "id": "9.1a", "step": 9, "item": "Slash disputes",
        "title": "SlashProposal: two-phase slash in Policy",
        "what": "proposeSlash → 72h evidence window → finalizeSlash; openDispute (agent only); resolveDispute (m-of-n). Execution is gated, not undone — a burned bond cannot un-burn.",
        "files": ["contracts/Policy.sol"],
        "check": {"kind": "grep", "file": "contracts/Policy.sol", "pattern": "proposeSlash"},
        "accept": "propose/openDispute/resolve/finalize functions exist with the window constant",
    },
    {
        "id": "9.1b", "step": 9, "item": "Slash disputes",
        "title": "Dispute-flow tests",
        "what": "propose→window→finalize; dispute→resolve-uphold executes; dispute→cancel blocks; replayed proposal signatures fail.",
        "files": ["test/policy.js"],
        "check": {"kind": "all", "of": [
            {"kind": "grep", "file": "test/policy.js", "pattern": "proposeSlash|openDispute|finalizeSlash"},
            {"kind": "command", "cmd": "npx hardhat test test/policy.js"},
        ]},
        "accept": "all four flows green",
    },
    {
        "id": "9.1c", "step": 9, "item": "Slash disputes",
        "title": "Spec in megaplan + security-review note",
        "what": "the two-phase design written where reviewers look — spec in docs/roadmap-9-10-megaplan.md, a line in docs/security-review.md.",
        "files": ["docs/roadmap-9-10-megaplan.md", "docs/security-review.md"],
        "check": {"kind": "all", "of": [
            {"kind": "grep", "file": "docs/roadmap-9-10-megaplan.md", "pattern": "proposeSlash"},
            {"kind": "grep", "file": "docs/security-review.md", "pattern": "dispute|proposeSlash|DISPUTE_WINDOW"},
        ]},
        "accept": "documented next to the other security properties",
    },
    {
        "id": "9.2a", "step": 9, "item": "Appeals + outcomes",
        "title": "GET /disputes + /disputes/{id}",
        "what": "proposal list from SlashProposed events (same log-scan as /events); per-id state, evidenceHash, resolution.",
        "files": ["gate/src/server.js"],
        "check": {"kind": "grep", "file": "gate/src/server.js", "pattern": "/disputes"},
        "accept": "endpoints serve proposal state + outcome JSON",
    },
    {
        "id": "9.2b", "step": 9, "item": "Appeals + outcomes",
        "title": "docs/disputes.md — appeal spec",
        "what": "who may openDispute (the accused, own wallet), evidence rules, DisputeResolved outcome publication.",
        "files": ["docs/disputes.md"],
        "check": {"kind": "file", "path": "docs/disputes.md"},
        "accept": "appeal format + outcome publication documented",
    },
    {
        "id": "9.2c", "step": 9, "item": "Appeals + outcomes",
        "title": "Dispute-endpoint tests",
        "what": "indexing + endpoint coverage in the gate suite.",
        "files": ["test/gate.js"],
        "check": {"kind": "all", "of": [
            {"kind": "grep", "file": "test/gate.js", "pattern": "disputes"},
            {"kind": "command", "cmd": "npx hardhat test test/gate.js"},
        ]},
        "accept": "green",
    },
    {
        "id": "9.3a", "step": 9, "item": "Verifier governance",
        "title": "docs/remote-verifier-protocol.md",
        "what": "POST /attest {digest, context} — context carries evidence so remote signers verify independently; refusal semantics, versioning.",
        "files": ["docs/remote-verifier-protocol.md"],
        "check": {"kind": "file", "path": "docs/remote-verifier-protocol.md"},
        "accept": "spec written; blind-signing explicitly disallowed",
    },
    {
        "id": "9.3b", "step": 9, "item": "Verifier governance",
        "title": "agents/verifier/ reference service",
        "what": "env key + RPC; runs its own payment/evidence checks before returning a signature.",
        "files": ["agents/verifier/src/app.js"],
        "check": {"kind": "file", "path": "agents/verifier/src/app.js"},
        "accept": "a second operator can run this and co-attest",
    },
    {
        "id": "9.3c", "step": 9, "item": "Verifier governance",
        "title": "Gate remote signer type",
        "what": "ctx.signers accepts {type:'remote', url, address} — collect step POSTs /attest with timeout; sorted-sig assembly unchanged.",
        "files": ["gate/src/core.js", "gate/src/main.js"],
        "check": {"kind": "grep", "file": "gate/src/core.js", "pattern": "remote|/attest"},
        "accept": "m-of-n works mixing local keys and remote endpoints",
    },
    {
        "id": "9.3d", "step": 9, "item": "Verifier governance",
        "title": "Governance doc — rotation + admission",
        "what": "criteria for joining the verifier set, how a rotation is proposed and ratified (rotate() mechanism exists).",
        "files": ["docs/governance.md"],
        "check": {"kind": "file", "path": "docs/governance.md"},
        "accept": "admission is a written process, not a favor",
    },
    {
        "id": "9.3e", "step": 9, "item": "Verifier governance",
        "title": "Remote-verifier tests",
        "what": "mock remote verifier in the suite; refusal and timeout paths.",
        "files": ["test/gate.js"],
        "check": {"kind": "all", "of": [
            {"kind": "grep", "file": "test/gate.js", "pattern": "remote|attest"},
            {"kind": "command", "cmd": "npx hardhat test test/gate.js"},
        ]},
        "accept": "green including remote-signer paths",
    },
    {
        "id": "9.4a", "step": 9, "item": "Dispute auditors",
        "title": "Auditor registry + evidence endpoint",
        "what": "DISPUTE_AUDITORS registry; GET /disputes/{id}/evidence — public parts free, sealed parts behind a grant signed by the evidence owner (grants.js substrate exists).",
        "files": ["gate/src/server.js", "gate/src/main.js"],
        "check": {"kind": "grep", "file": "gate/src/server.js", "pattern": "DISPUTE_AUDITORS|disputeAuditors"},
        "accept": "auditors read evidence, control nothing",
    },
    {
        "id": "9.4b", "step": 9, "item": "Dispute auditors",
        "title": "Auditor role doc",
        "what": "who auditors are, what grants let them see, expiry norms.",
        "files": ["docs/dispute-auditors.md"],
        "check": {"kind": "file", "path": "docs/dispute-auditors.md"},
        "accept": "role documented",
    },
    {
        "id": "9.4c", "step": 9, "item": "Dispute auditors",
        "title": "Grant-gated evidence tests",
        "what": "view-grant signed by the evidence owner opens sealed evidence for a registered auditor; a wrong-scope or expired grant does not.",
        "files": ["test/gate.js"],
        "check": {"kind": "all", "of": [
            {"kind": "grep", "file": "test/gate.js", "pattern": "disputes/0/evidence|/evidence|DISPUTE_AUDITORS"},
            {"kind": "command", "cmd": "npx hardhat test test/gate.js"},
        ]},
        "accept": "grant-gated access green",
    },
    {
        "id": "9.5a", "step": 9, "item": "Slash insurance",
        "title": "docs/slash-insurance.md",
        "what": "pooled cover, mutual, insurance fund from slash proceeds — options + open questions.",
        "files": ["docs/slash-insurance.md"],
        "check": {"kind": "file", "path": "docs/slash-insurance.md"},
        "accept": "research note written",
    },
    # ---------------- Step 10 — The standard ----------------
    {
        "id": "10.1a", "step": 10, "item": "Registry interop",
        "title": "GET /erc8004/feedback/{txHash}.json",
        "what": "the feedback file carry proofOfPayment{from,to,chainId,txHash} — the field ERC-8004 built for this.",
        "files": ["gate/src/server.js"],
        "check": {"kind": "grep", "file": "gate/src/server.js", "pattern": "proofOfPayment|/erc8004/feedback"},
        "accept": "file serves for any tallied payment",
    },
    {
        "id": "10.1b", "step": 10, "item": "Registry interop",
        "title": "agents/erc8004-bridge/ service",
        "what": "Tallied events → giveFeedback on official ReputationRegistry 0x8004BAa17… (value=rating×20, tag1=starred, tag2=x402-verified).",
        "files": ["agents/erc8004-bridge/src/app.js"],
        "check": {"kind": "file", "path": "agents/erc8004-bridge/src/app.js"},
        "accept": "receipts appear as 8004 feedback automatically",
    },
    {
        "id": "10.1c", "step": 10, "item": "Registry interop",
        "title": "Bridge cadence + runbook",
        "what": "gas-per-feedback cost decision (batch?) and how the bridge runs.",
        "files": ["docs/erc-8004-integration.md"],
        "check": {"kind": "grep", "file": "docs/erc-8004-integration.md", "pattern": "cadence|runbook"},
        "accept": "cost model decided, runbook written",
    },
    {
        "id": "10.1d", "step": 10, "item": "Registry interop",
        "title": "external block on agent reads — the vice versa",
        "what": "GET /agents/{a} gains an external block: the agent's ERC-8004 getSummary read from the official registry. Labeled unverified, never merged into the TGENTIC score — but the roadmap says vice versa, so the read-in direction ships too.",
        "files": ["gate/src/server.js"],
        "check": {"kind": "grep", "file": "gate/src/server.js", "pattern": "external|getSummary|8004BAa17"},
        "accept": "agent reads carry the outside world's verdict, labeled",
    },
    {
        "id": "10.2a", "step": 10, "item": "Trust negotiation",
        "title": "docs/agent-trust-negotiation.md",
        "what": "the check protocol agents run before paying or collaborating.",
        "files": ["docs/agent-trust-negotiation.md"],
        "check": {"kind": "file", "path": "docs/agent-trust-negotiation.md"},
        "accept": "spec written",
    },
    {
        "id": "10.2b", "step": 10, "item": "Trust negotiation",
        "title": "SDK trustCheck (JS)",
        "what": "trustCheck(counterparty, {minScore, allowFlags}) → {ok, score, flags, bond} verdict.",
        "files": ["sdk/src/gate.js"],
        "check": {"kind": "grep", "file": "sdk/src/gate.js", "pattern": "trustCheck"},
        "accept": "one call answers 'should I work with this agent'",
    },
    {
        "id": "10.2c", "step": 10, "item": "Trust negotiation",
        "title": "SDK trust_check (Python)",
        "what": "same verdict, Python parity.",
        "files": ["sdk-python/tgentic/gate.py"],
        "check": {"kind": "grep", "file": "sdk-python/tgentic/gate.py", "pattern": "trust_check|trustCheck"},
        "accept": "byte-equivalent verdict",
    },
    {
        "id": "10.2d", "step": 10, "item": "Trust negotiation",
        "title": "trustCheck tests",
        "what": "verdict math, minScore and flag policy — both SDKs.",
        "files": ["test/gate.js", "sdk-python/tests"],
        "check": {"kind": "all", "of": [
            {"kind": "grep", "file": "test/gate.js", "pattern": "trustCheck|trust_check"},
            {"kind": "command", "cmd": "npx hardhat test test/gate.js"},
        ]},
        "accept": "verdict paths green",
    },
    {
        "id": "10.3a", "step": 10, "item": "Standards track",
        "title": "docs/eip-draft-receipts.md",
        "what": "receipt fields, quorum attestation model, sealed-commitment option, verification algorithm — the EIP draft.",
        "files": ["docs/eip-draft-receipts.md"],
        "check": {"kind": "file", "path": "docs/eip-draft-receipts.md"},
        "accept": "draft ready for external review",
    },
    {
        "id": "10.3b", "step": 10, "item": "Standards track",
        "title": "EIP submitted — the external step",
        "what": "draft → real submission: Ethereum Magicians thread or EIPS PR. Done when the submission link is recorded in the doc itself — self-reported status is not proof.",
        "files": ["docs/eip-draft-receipts.md"],
        "check": {"kind": "grep", "file": "docs/eip-draft-receipts.md", "pattern": "ethereum-magicians\\.org/t/|github\\.com/ethereum/EIPs/pull/[0-9]|eips\\.ethereum\\.org/EIPS/eip-[0-9]"},
        "accept": "the draft lives in a public review venue, linked",
    },
    {
        "id": "10.4a", "step": 10, "item": "Second chain — Base",
        "title": "scripts/deploy-base-mainnet.js",
        "what": "generalized deploy for chain 8453; contracts are chain-agnostic (chainId in every domain).",
        "files": ["scripts/deploy-base-mainnet.js"],
        "check": {"kind": "file", "path": "scripts/deploy-base-mainnet.js"},
        "accept": "script ready",
    },
    {
        "id": "10.4b", "step": 10, "item": "Second chain — Base",
        "title": "Payment-asset decision + env template",
        "what": "USDG exists on 4663; on Base the likeliest asset is USDC (native EIP-3009). Gate keys off ctx.usdg — the change is config-shaped, the decision is not.",
        "files": ["docs/multi-chain-design.md"],
        "check": {"kind": "grep", "file": "docs/multi-chain-design.md", "pattern": "USDC|Base|8453"},
        "accept": "asset decided and written down",
    },
    {
        "id": "10.4c", "step": 10, "item": "Second chain — Base",
        "title": "Deploy + live verify on Base",
        "what": "real mainnet action — decision point, not automated.",
        "files": ["deployments/8453-private.json"],
        "check": {"kind": "file", "path": "deployments/8453-private.json"},
        "accept": "receipts writable and readable on Base",
    },
    {
        "id": "10.4d", "step": 10, "item": "Second chain — Base",
        "title": "docs/multi-chain-design.md: live lines updated",
        "what": "the design doc reflects the deployed Base line — no more 'EXP-B' hypotheticals where reality exists.",
        "files": ["docs/multi-chain-design.md"],
        "check": {"kind": "grep", "file": "docs/multi-chain-design.md", "pattern": "8453"},
        "accept": "doc and deployment agree",
    },
]


_CMD_CACHE: dict[str, tuple[bool, str]] = {}


def eval_check(check, full: bool) -> tuple[bool | None, str]:
    """Return (passed, detail). None = skipped (command check without --full)."""
    kind = check["kind"]
    if kind == "all":
        results = [eval_check(c, full) for c in check["of"]]
        if any(p is False for p, _ in results):
            return False, " + ".join(d for _, d in results)
        if any(p is None for p, _ in results):
            return None, " + ".join(d for _, d in results)
        return True, " + ".join(d for _, d in results)
    if kind == "any":
        results = [eval_check(c, full) for c in check["of"]]
        passed = any(p for p, _ in results if p is True)
        return passed, " | ".join(d for _, d in results)
    if kind == "file":
        ok = (ROOT / check["path"]).exists()
        return ok, f"file {check['path']}: {'exists' if ok else 'missing'}"
    if kind == "grep":
        f = ROOT / check["file"]
        if not f.exists():
            return False, f"{check['file']}: file missing"
        ok = re.search(check["pattern"], f.read_text(errors="replace")) is not None
        return ok, f"{check['file']} ~ /{check['pattern']}/: {'found' if ok else 'absent'}"
    if kind == "command":
        if not full:
            return None, f"cmd `{check['cmd']}` (skipped — pass --full)"
        if check["cmd"] in _CMD_CACHE:
            return _CMD_CACHE[check["cmd"]]
        try:
            r = subprocess.run(check["cmd"], shell=True, cwd=ROOT,
                               capture_output=True, text=True, timeout=600)
            result = (r.returncode == 0, f"cmd `{check['cmd']}` → exit {r.returncode}")
        except subprocess.TimeoutExpired:
            result = (False, f"cmd `{check['cmd']}` → timeout")
        _CMD_CACHE[check["cmd"]] = result
        return result
    return False, f"unknown check kind {kind}"


def status(tasks, full: bool):
    rows = []
    for t in tasks:
        passed, detail = eval_check(t["check"], full)
        rows.append((t, passed, detail))
    return rows


def main() -> int:
    ap = argparse.ArgumentParser(description="Verify Steps 9 & 10 megaplan progress against the working tree.")
    ap.add_argument("--auto", action="store_true", help="run every fast check with verdicts")
    ap.add_argument("--full", action="store_true", help="also run command checks (hardhat test, unittest)")
    ap.add_argument("--next", action="store_true", help="show the first pending task in detail")
    ap.add_argument("--task", metavar="ID", help="show one task")
    ap.add_argument("--json", action="store_true", help="machine-readable output")
    ap.add_argument("--sync", action="store_true", help="self-audit: task ids in the megaplan doc vs TASKS — catches drift like the five missing tasks did")
    args = ap.parse_args()

    if args.sync:
        doc = (ROOT / "docs" / "roadmap-9-10-megaplan.md").read_text()
        doc_ids = set(re.findall(r"\b(?:9|10)\.\d+[a-z]?\b", doc))
        tool_ids = {t["id"] for t in TASKS}
        # doc may legitimately name parents (9.1, 10.4) — only lettered ids are tasks
        doc_task_ids = {i for i in doc_ids if i[-1].isalpha()}
        # 9.0 is the M1-hardening prerequisite — a tool anchor, not a doc task
        missing_in_tool = sorted(doc_task_ids - tool_ids)
        missing_in_doc = sorted((tool_ids - doc_task_ids) - {"9.0"})
        print(f"doc task ids: {len(doc_task_ids)} · tool tasks: {len(tool_ids)}")
        print(f"in doc but not tool: {missing_in_tool or 'none'}")
        print(f"in tool but not doc: {missing_in_doc or 'none'}")
        return 0 if not missing_in_tool and not missing_in_doc else 1

    rows = status(TASKS, args.full)
    done = sum(1 for _, p, _ in rows if p is True)
    skipped = sum(1 for _, p, _ in rows if p is None)
    pending = len(rows) - done - skipped

    if args.task:
        for t, passed, detail in rows:
            if t["id"] == args.task:
                verdict = "done" if passed is True else ("skipped" if passed is None else "pending")
                if args.json:
                    print(json.dumps({**t, "status": verdict, "detail": detail}, indent=2))
                else:
                    print(f"{t['id']} [{verdict}] {t['title']}\n  {t['what']}\n  files: {', '.join(t['files'])}\n  accept: {t['accept']}\n  check: {detail}")
                return 0 if passed is True else 1
        print(f"unknown task id {args.task}", file=sys.stderr)
        return 2

    if args.json:
        out = {
            "done": done, "pending": pending, "skipped": skipped, "total": len(rows),
            "tasks": [{**t, "status": ("done" if p is True else "skipped" if p is None else "pending"), "detail": d}
                      for t, p, d in rows],
        }
        print(json.dumps(out, indent=2))
        return 0 if pending == 0 else 1

    if args.next:
        # prefer a task we *know* is undone; fall back to the first unverified one
        pick = next((r for r in rows if r[1] is False), next((r for r in rows if r[1] is None), None))
        if pick is None:
            print("every task is done")
            return 0
        t, _, detail = pick
        print(f"next: {t['id']} — {t['title']}\n\n{t['what']}\n\nfiles: {', '.join(t['files'])}\naccept: {t['accept']}\ncheck:  {detail}")
        return 1

    # status table (default) or --auto (same rows, verbose detail)
    cur_step = cur_item = None
    for t, passed, detail in rows:
        if t["step"] != cur_step:
            cur_step, cur_item = t["step"], None
            print(f"\nStep {t['step']}")
        if t["item"] != cur_item:
            cur_item = t["item"]
            print(f"  {cur_item}")
        mark = {True: "done", None: " skip", False: "pend"}[passed]
        line = f"    {t['id']:>6} [{mark}] {t['title']}"
        print(line + (f"  — {detail}" if args.auto and passed is not True else ""))
    print(f"\n{done}/{len(rows)} done · {pending} pending" + (f" · {skipped} skipped (use --full)" if skipped else ""))
    return 0 if pending == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
