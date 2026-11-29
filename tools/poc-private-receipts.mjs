// PoC: Step 8 private-receipt mechanics — commitments, nullifiers, a Merkle
// tree, portable membership proofs, and unique-payer counting. Runs the
// contract-side logic in JS so the design is demonstrable, not just asserted.
// Hashes use keccak (PoC) — the Noir circuit will use Poseidon in-circuit;
// the scheme is identical either way.
import { keccak256, encodePacked } from "viem";

const H = (...args) => keccak256(encodePacked(args[0], args.slice(1)));

// ---- primitives ------------------------------------------------------------

const commitment = ({ payer, agent, amount, rating, salt }) =>
  H(["address", "address", "uint256", "uint8", "bytes32"], payer, agent, amount, rating, salt);

const nullifier = ({ payerSecret, agent }) =>
  H(["bytes32", "address"], payerSecret, agent);

// ---- incremental Merkle tree (the on-chain structure, mirrored) ------------

class Merkle {
  constructor() { this.leaves = []; }
  insert(leaf) { this.leaves.push(leaf); return this.leaves.length - 1; }
  // An unpaired node is hashed with itself at each level — that keeps every
  // leaf's proof path the same depth and makes verification positional.
  static _levelUp(level) {
    const next = [];
    for (let i = 0; i < level.length; i += 2)
      next.push(H(["bytes32", "bytes32"], level[i], i + 1 < level.length ? level[i + 1] : level[i]));
    return next;
  }
  get root() {
    if (!this.leaves.length) return "0x" + "0".repeat(64);
    let level = [...this.leaves];
    while (level.length > 1) level = Merkle._levelUp(level);
    return level[0];
  }
  proof(i) {
    const path = [];
    let idx = i, level = [...this.leaves];
    while (level.length > 1) {
      path.push(idx % 2 ? level[idx - 1] : (idx + 1 < level.length ? level[idx + 1] : level[idx]));
      idx = Math.floor(idx / 2);
      level = Merkle._levelUp(level);
    }
    return path;
  }
  static verify(leaf, i, path, root) {
    let node = leaf;
    for (const p of path) {
      node = i % 2 ? H(["bytes32", "bytes32"], p, node) : H(["bytes32", "bytes32"], node, p);
      i = Math.floor(i / 2);
    }
    return node === root;
  }
}

// ---- the "contract" — what tallyPrivate would enforce on-chain -------------

const state = {
  tree: new Merkle(), usedNullifier: new Set(),
  reputation: new Map(), receipts: new Map(), payers: new Map(),
};

function tallyPrivate(agent, commit, nul, amount, rating) {
  state.tree.insert(commit);
  if (!state.usedNullifier.has(nul)) {
    state.usedNullifier.add(nul);
    state.payers.set(agent, (state.payers.get(agent) ?? 0) + 1); // new distinct payer
  }
  state.receipts.set(agent, (state.receipts.get(agent) ?? 0) + 1);
  state.reputation.set(agent, (state.reputation.get(agent) ?? 0n) + BigInt(amount) * BigInt(rating));
}

// ---- demo ------------------------------------------------------------------

const AGENT = "0x4faa3f4f265d0460ee673cce9a6dfcc637dff225";
const mk = (i) => ({ // a payer's hidden identity + their receipt
  payer: `0x${"a".repeat(39)}${i}`, secret: keccak256(encodePacked(["string"], [`secret-${i}`])),
  amount: 10000n, rating: 5, salt: keccak256(encodePacked(["string"], [`salt-${i}`])),
});

console.log("== private receipts: three payers, one repeats ==\n");
const [p1, p2] = [mk(1), mk(2)];
const demo = [p1, p2, p1]; // payer1 buys twice — repeat business

for (const [j, p] of demo.entries()) {
  const c = commitment({ ...p, agent: AGENT });
  const n = nullifier({ payerSecret: p.secret, agent: AGENT });
  tallyPrivate(AGENT, c, n, p.amount, p.rating);
  console.log(`receipt ${j + 1}: commitment ${c.slice(0, 18)}…  nullifier ${n.slice(0, 18)}…`);
}
console.log(`\non-chain counts: receipts=${state.receipts.get(AGENT)} payers=${state.payers.get(AGENT)} reputation=${state.reputation.get(AGENT)}`);
console.log(`  → 3 receipts from 2 DISTINCT payers — the repeat payer's nullifier was already used,`);
console.log(`    so payers stayed 2. Unique-payer counting survives hidden identities.\n`);

console.log("== portability: a receipt the agent can carry anywhere ==\n");
const i = 1; // receipt #2 (payer2)
const leafC = commitment({ ...p2, agent: AGENT });
const proof = { agent: AGENT, amount: p2.amount.toString(), rating: p2.rating, salt: p2.salt, merklePath: state.tree.proof(i), root: state.tree.root };
const offchainOk = Merkle.verify(leafC, i, proof.merklePath, proof.root);
console.log(`verifier recomputes commitment from preimage → Merkle path → root`);
console.log(`off-chain verification (no RPC scan): ${offchainOk ? "VALID" : "INVALID"}`);

const tampered = Merkle.verify(commitment({ ...p2, agent: AGENT, amount: 999999n }), i, proof.merklePath, proof.root);
console.log(`same proof with a forged amount:          ${tampered ? "VALID" : "INVALID — proof binds the real values"}`);
