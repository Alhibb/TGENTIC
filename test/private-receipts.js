const { expect } = require("chai");
const { ethers } = require("hardhat");

const DEPTH = 20;
const rnd = () => ethers.hexlify(ethers.randomBytes(32));
const pair = (a, b) => ethers.keccak256(ethers.concat([a, b]));
const zeroAt = (d) => { let z = ethers.ZeroHash; for (let i = 0; i < d; i++) z = pair(z, z); return z; };
// Merkle path for leaf idx in the frontier tree — siblings beyond the
// inserted range are the empty-subtree zeros, same as the contract.
const pathFor = (leaves, idx) => {
  let level = new Map(leaves.map((l, i) => [i, l]));
  const path = [];
  let pos = idx;
  for (let i = 0; i < DEPTH; i++) {
    path.push(level.get(pos ^ 1) ?? zeroAt(i));
    const next = new Map();
    for (const [k, v] of level) {
      const sib = level.get(k ^ 1) ?? zeroAt(i);
      next.set(k >> 1, (k & 1) === 0 ? pair(v, sib) : pair(sib, v));
    }
    level = next; pos >>= 1;
  }
  return path;
};

describe("PrivateReceipts (Step 8, Phase A)", () => {
  let deployer, policy, stranger, agent;
  let usdg, receipts, priv;

  beforeEach(async () => {
    [deployer, policy, stranger, agent] = await ethers.getSigners();
    usdg = await ethers.deployContract("MockToken", ["Test USDG", "tUSDG", 6, 0]);
    receipts = await ethers.deployContract("Receipts", [await usdg.getAddress(), 1000n]);
    priv = await ethers.deployContract("PrivateReceipts", [await receipts.getAddress()]);
    await priv.setPolicy(policy.address);
  });

  it("counts a private tally like a public one — rep, receipts, leaf, root", async () => {
    const c1 = rnd(), n1 = rnd();
    await priv.connect(policy).tallyPrivate(agent.address, c1, n1, rnd(), 10000n, 5);
    expect(await priv.privateReputation(agent.address)).to.equal(50000n);
    expect(await priv.privateReceipts(agent.address)).to.equal(1n);
    expect(await priv.privatePayers(agent.address)).to.equal(1n);
    expect(await priv.leafCount()).to.equal(1n);
    const root = await priv.portableRoot();
    expect(root).to.not.equal(zeroAt(DEPTH));
    expect(await priv.knownRoot(root)).to.equal(true);
  });

  it("repeat nullifier = repeat business: counts receipts, not payers", async () => {
    const n = rnd();
    await priv.connect(policy).tallyPrivate(agent.address, rnd(), n, rnd(), 100n, 5);
    await priv.connect(policy).tallyPrivate(agent.address, rnd(), n, rnd(), 200n, 4);
    await priv.connect(policy).tallyPrivate(agent.address, rnd(), rnd(), rnd(), 50n, 3);
    expect(await priv.privateReceipts(agent.address)).to.equal(3n);
    expect(await priv.privatePayers(agent.address)).to.equal(2n);
    expect(await priv.privateReputation(agent.address)).to.equal(100n * 5n + 200n * 4n + 50n * 3n);
  });

  it("rejects commitment replay, bad inputs, and non-policy callers", async () => {
    const c = rnd();
    await priv.connect(policy).tallyPrivate(agent.address, c, rnd(), rnd(), 100n, 5);
    await expect(priv.connect(policy).tallyPrivate(agent.address, c, rnd(), rnd(), 100n, 5)).to.be.revertedWithCustomError(priv, "AlreadyTallied");
    await expect(priv.connect(policy).tallyPrivate(ethers.ZeroAddress, rnd(), rnd(), rnd(), 100n, 5)).to.be.revertedWithCustomError(priv, "BadInput");
    await expect(priv.connect(policy).tallyPrivate(agent.address, ethers.ZeroHash, rnd(), rnd(), 100n, 5)).to.be.revertedWithCustomError(priv, "BadInput");
    await expect(priv.connect(policy).tallyPrivate(agent.address, rnd(), rnd(), rnd(), 0, 5)).to.be.revertedWithCustomError(priv, "BadInput");
    await expect(priv.connect(policy).tallyPrivate(agent.address, rnd(), rnd(), rnd(), 100n, 6)).to.be.revertedWithCustomError(priv, "BadInput");
    await expect(priv.connect(stranger).tallyPrivate(agent.address, rnd(), rnd(), rnd(), 100n, 5)).to.be.revertedWithCustomError(priv, "NotPolicy");
  });

  it("score() = public + private reputation, gated by the same bond", async () => {
    // Below minBond in the public layer: private history still reads as zero.
    await priv.connect(policy).tallyPrivate(agent.address, rnd(), rnd(), rnd(), 100n, 5);
    expect(await priv.score(agent.address)).to.equal(0n);
    // Bond up, add a public tally — score is the sum of both layers.
    await usdg.transfer(agent.address, 2000n);
    await usdg.connect(agent).approve(await receipts.getAddress(), 2000n);
    await receipts.connect(agent).deposit(2000n);
    await receipts.setPolicy(policy.address);
    await receipts.connect(policy).tally(agent.address, stranger.address, rnd(), 40n, 4);
    expect(await priv.score(agent.address)).to.equal(500n + 160n);
  });

  it("a carried Merkle proof verifies against a historical root", async () => {
    const leaves = [];
    const commits = [rnd(), rnd(), rnd()];
    for (let i = 0; i < commits.length; i++) {
      await priv.connect(policy).tallyPrivate(agent.address, commits[i], rnd(), rnd(), 10n, 5);
      leaves.push(commits[i]);
    }
    // Proof for the first leaf must still verify after two more inserts.
    const path = pathFor(leaves, 0);
    expect(await priv.verifyProof(commits[0], path, 0)).to.equal(true);
    // And a tampered preimage or wrong index must not.
    expect(await priv.verifyProof(rnd(), path, 0)).to.equal(false);
    expect(await priv.verifyProof(commits[0], pathFor(leaves, 1), 0)).to.equal(false);
  });

  it("slashPrivate wipes private reputation, counts remain honest", async () => {
    await priv.connect(policy).tallyPrivate(agent.address, rnd(), rnd(), rnd(), 100n, 5);
    await priv.connect(policy).slashPrivate(agent.address);
    expect(await priv.privateReputation(agent.address)).to.equal(0n);
    expect(await priv.privateReceipts(agent.address)).to.equal(1n);
  });

  it("one paymentRef funds exactly one private receipt (cross-layer replay)", async () => {
    const ref = ethers.keccak256(ethers.id("tx"));
    await priv.connect(policy).tallyPrivate(agent.address, rnd(), rnd(), ref, 100n, 5);
    // Same payment, different commitment and nullifier — still rejected.
    await expect(priv.connect(policy).tallyPrivate(agent.address, rnd(), rnd(), ref, 100n, 5)).to.be.revertedWithCustomError(priv, "AlreadyTallied");
  });

  describe("e2e via Policy m-of-n", () => {
    let v1, v2, v3, pol;

    const signed = async (digest, signers) => {
      const bytes = ethers.getBytes(digest);
      const pairs = await Promise.all(signers.map(async (s) => ({ sig: await s.signMessage(bytes), addr: s.address })));
      pairs.sort((a, b) => (BigInt(a.addr) < BigInt(b.addr) ? -1 : 1));
      return pairs.map((p) => p.sig);
    };

    beforeEach(async () => {
      [, v1, v2, v3] = await ethers.getSigners();
      pol = await ethers.deployContract("Policy", [await receipts.getAddress(), [v1.address, v2.address, v3.address], 2n]);
      // Fresh sibling — the shared fixture already wired `policy` as its caller.
      priv = await ethers.deployContract("PrivateReceipts", [await receipts.getAddress()]);
      await priv.setPolicy(await pol.getAddress());
      await pol.setPrivateReceipts(await priv.getAddress());
    });

    it("submitPrivateTally: quorum-signed, paymentRef-bound, lands in the tree", async () => {
      const c = rnd(), n = rnd(), ref = ethers.keccak256(ethers.id("pay"));
      const sigs = await signed(await pol.privateTallyDigest(agent.address, c, n, ref, 100n, 5), [v1, v2]);
      await pol.connect(stranger).submitPrivateTally(agent.address, c, n, ref, 100n, 5, sigs); // submitter only pays gas
      expect(await priv.privateReceipts(agent.address)).to.equal(1n);
      expect(await priv.privatePayers(agent.address)).to.equal(1n);
      expect(await priv.usedPaymentRef(ref)).to.equal(true);
      expect(await priv.leafCount()).to.equal(1n);
    });

    it("rejects under-quorum and non-verifier signatures; unwired layer reverts", async () => {
      const c = rnd(), n = rnd(), ref = rnd();
      const one = await signed(await pol.privateTallyDigest(agent.address, c, n, ref, 100n, 5), [v1]);
      await expect(pol.submitPrivateTally(agent.address, c, n, ref, 100n, 5, one)).to.be.revertedWithCustomError(pol, "NotEnoughSigners");
      const bad = await signed(await pol.privateTallyDigest(agent.address, c, n, ref, 100n, 5), [v1, deployer]);
      await expect(pol.submitPrivateTally(agent.address, c, n, ref, 100n, 5, bad)).to.be.revertedWithCustomError(pol, "NotVerifier");
      const pol2 = await ethers.deployContract("Policy", [await receipts.getAddress(), [v1.address, v2.address], 2n]);
      const sigs2 = await signed(await pol2.privateTallyDigest(agent.address, c, n, ref, 100n, 5), [v1, v2]);
      await expect(pol2.submitPrivateTally(agent.address, c, n, ref, 100n, 5, sigs2)).to.be.revertedWithCustomError(pol2, "BadInput");
    });
  });
});
