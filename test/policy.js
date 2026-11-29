// Step 2 tests: the state/policy split. An m-of-n verifier set approves actions
// with signatures; anyone may submit; the set can rotate without touching state.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

describe("policy (Step 2: state/policy split, m-of-n)", function () {
  let bond, receipts, policy, v1, v2, v3, nv1, nv2, agent, payer, rando;

  beforeEach(async () => {
    [v1, v2, v3, nv1, nv2, agent, payer, rando] = await ethers.getSigners();
    bond = await ethers.deployContract("MockToken", ["Bond", "BOND", 18, 0]);
    receipts = await ethers.deployContract("Receipts", [await bond.getAddress(), 0]);
    policy = await ethers.deployContract("Policy", [await receipts.getAddress(), [v1.address, v2.address, v3.address], 2n]);
    await receipts.setPolicy(await policy.getAddress());
  });

  // Sign a digest with `signers`, returning signatures sorted by recovered address (what Policy expects).
  const signed = async (digest, signers) => {
    const bytes = ethers.getBytes(digest);
    const pairs = await Promise.all(signers.map(async (s) => {
      const sig = await s.signMessage(bytes);
      return { sig, addr: ethers.verifyMessage(bytes, sig) };
    }));
    pairs.sort((a, b) => BigInt(a.addr) < BigInt(b.addr) ? -1 : 1);
    return pairs.map((p) => p.sig);
  };

  const tallyAction = () => ({
    agent: agent.address, payer: payer.address, txHash: ethers.id("tx-1"),
    amount: 1_000_000n, rating: 4,
  });

  async function submitTally(signers, action = tallyAction()) {
    const sigs = await signed(await policy.tallyDigest(action.agent, action.payer, action.txHash, action.amount, action.rating), signers);
    return policy.submitTally(action.agent, action.payer, action.txHash, action.amount, action.rating, sigs);
  }

  it("records a tally with m-of-n verifier signatures, submitted by anyone", async () => {
    await submitTally([v1, v2]); // the signatures carry the authority; rando could submit too
    expect(await receipts.reputation(agent.address)).to.equal(1_000_000n * 4n);
    expect(await receipts.receipts(agent.address)).to.equal(1n);
    expect(await receipts.payers(agent.address)).to.equal(1n);
    expect(await receipts.used(ethers.id("tx-1"))).to.equal(true);
  });

  it("rejects fewer signatures than the threshold", async () => {
    const a = tallyAction();
    const sigs = await signed(await policy.tallyDigest(a.agent, a.payer, a.txHash, a.amount, a.rating), [v1]);
    await expect(policy.submitTally(a.agent, a.payer, a.txHash, a.amount, a.rating, sigs))
      .to.be.revertedWithCustomError(policy, "NotEnoughSigners").withArgs(1n, 2n);
  });

  it("rejects a duplicated signer", async () => {
    const a = tallyAction();
    const sig = (await signed(await policy.tallyDigest(a.agent, a.payer, a.txHash, a.amount, a.rating), [v1]))[0];
    await expect(policy.submitTally(a.agent, a.payer, a.txHash, a.amount, a.rating, [sig, sig]))
      .to.be.revertedWithCustomError(policy, "DuplicateSigner");
  });

  it("rejects a signature from a non-verifier", async () => {
    await expect(submitTally([v1, rando])).to.be.revertedWithCustomError(policy, "NotVerifier").withArgs(rando.address);
  });

  it("rejects a replayed receipt (the state layer's anti-replay stands)", async () => {
    await submitTally([v1, v2]);
    await expect(submitTally([v2, v3])).to.be.revertedWithCustomError(receipts, "AlreadyTallied");
  });

  it("slash burns the bond and wipes the reputation, with the evidence hash signed by the verifiers", async () => {
    await submitTally([v1, v2]);
    await bond.transfer(agent.address, 100n);
    await bond.connect(agent).approve(await receipts.getAddress(), 100n);
    await receipts.connect(agent).deposit(100n);
    expect(await receipts.reputation(agent.address)).to.equal(1_000_000n * 4n);

    const evidence = ethers.id("evidence: two self-transfers between the same pair, 10 minutes apart");
    const sigs = await signed(await policy.slashDigest(agent.address, 100n, ethers.id("wash trading"), evidence), [v2, v3]);
    await expect(policy.submitSlash(agent.address, 100n, "wash trading", evidence, sigs))
      .to.emit(policy, "SlashSubmitted").withArgs(agent.address, 100n, evidence, "wash trading", (await ethers.getSigners())[0].address);

    expect(await receipts.reputation(agent.address)).to.equal(0n);
    expect(await bond.balanceOf("0x000000000000000000000000000000000000dEaD")).to.equal(100n);
  });

  it("a signed slash is single-use: the nonce makes replays recover the wrong signers", async () => {
    await bond.transfer(agent.address, 100n);
    await bond.connect(agent).approve(await receipts.getAddress(), 100n);
    await receipts.connect(agent).deposit(100n);
    const evidence = ethers.id("evidence");
    const sigs = await signed(await policy.slashDigest(agent.address, 100n, ethers.id("wash trading"), evidence), [v2, v3]);
    await policy.submitSlash(agent.address, 100n, "wash trading", evidence, sigs);
    // The same signatures build a different digest now — recovery misses the verifier set.
    await expect(policy.submitSlash(agent.address, 100n, "wash trading", evidence, sigs)).to.be.reverted;
  });

  it("the reason is signed too: an approved slash cannot be re-reasoned", async () => {
    await bond.transfer(agent.address, 100n);
    await bond.connect(agent).approve(await receipts.getAddress(), 100n);
    await receipts.connect(agent).deposit(100n);
    const evidence = ethers.id("evidence");
    const sigs = await signed(await policy.slashDigest(agent.address, 100n, ethers.id("wash trading"), evidence), [v2, v3]);
    await expect(policy.submitSlash(agent.address, 100n, "totally different story", evidence, sigs)).to.be.reverted;
  });

  it("a slash wipes the private layer too — no sealed reputation survives", async () => {
    const priv = await ethers.deployContract("PrivateReceipts", [await receipts.getAddress()]);
    await priv.setPolicy(await policy.getAddress());
    await policy.connect(v1).setPrivateReceipts(await priv.getAddress()); // v1 is the deployer
    const commitment = ethers.id("c"), nullifier = ethers.id("n"), paymentRef = ethers.id("p");
    const tallySigs = await signed(await policy.privateTallyDigest(agent.address, commitment, nullifier, paymentRef, 50n, 5n), [v1, v2]);
    await policy.submitPrivateTally(agent.address, commitment, nullifier, paymentRef, 50n, 5n, tallySigs);
    expect(await priv.privateReputation(agent.address)).to.equal(250n);
    await bond.transfer(agent.address, 100n);
    await bond.connect(agent).approve(await receipts.getAddress(), 100n);
    await receipts.connect(agent).deposit(100n);
    const evidence = ethers.id("evidence");
    const sigs = await signed(await policy.slashDigest(agent.address, 100n, ethers.id("wash trading"), evidence), [v2, v3]);
    await policy.submitSlash(agent.address, 100n, "wash trading", evidence, sigs);
    expect(await receipts.reputation(agent.address)).to.equal(0n);
    expect(await priv.privateReputation(agent.address)).to.equal(0n); // the sealed side dies with it
    expect(await priv.score(agent.address)).to.equal(0n);
  });

  it("rotates the verifier set without touching state, and the old set loses power", async () => {
    const next = [nv1.address, nv2.address];
    const sigs = await signed(await policy.rotationDigest(next, 2n), [v1, v3]);
    await expect(policy.rotate(next, 2n, sigs)).to.emit(policy, "Rotated").withArgs(next, 2n, 1n);
    expect(await policy.rotationNonce()).to.equal(1n);

    // the new set can tally...
    await submitTally([nv1, nv2]);
    expect(await receipts.receipts(agent.address)).to.equal(1n);

    // ...and the old set no longer counts (signatures are checked in sorted order, so the lower address is reported)
    const a = { ...tallyAction(), txHash: ethers.id("tx-2") };
    await expect(submitTally([v1, v2], a)).to.be.revertedWithCustomError(policy, "NotVerifier").withArgs(v2.address);
  });

  it("the state layer refuses direct calls from anyone but the policy", async () => {
    const a = tallyAction();
    await expect(receipts.connect(rando).tally(a.agent, a.payer, a.txHash, a.amount, a.rating))
      .to.be.revertedWithCustomError(receipts, "NotPolicy");
  });

  it("setPolicy can be wired exactly once", async () => {
    await expect(receipts.setPolicy(rando.address)).to.be.revertedWithCustomError(receipts, "BadInput");
  });

  // Step 9.1: a slash the accused can contest — propose → 72h window → finalize.
  describe("slash proposals (Step 9: evidence window)", function () {
    const WINDOW = 72n * 3600n;
    let evidence;

    async function proposeId(signers, reason = "wash trading") {
      evidence = ethers.id("evidence: wash trading pattern");
      const sigs = await signed(await policy.proposalDigest(agent.address, 100n, ethers.id(reason), evidence), signers);
      const tx = await policy.proposeSlash(agent.address, 100n, reason, evidence, sigs);
      const receipt = await tx.wait();
      const log = receipt.logs.find((l) => l.fragment?.name === "SlashProposed");
      return log.args.proposalId;
    }

    it("an uncontested proposal executes after the window", async () => {
      await submitTally([v1, v2]);
      await bond.transfer(agent.address, 100n);
      await bond.connect(agent).approve(await receipts.getAddress(), 100n);
      await receipts.connect(agent).deposit(100n);

      const id = await proposeId([v1, v2]);
      const p = await policy.proposals(id);
      expect(p.state).to.equal(0n); // Pending
      expect(p.agent).to.equal(agent.address);

      // inside the window it cannot execute
      await expect(policy.finalizeSlash(id, "wash trading")).to.be.revertedWithCustomError(policy, "BadProposalState");

      await time.increase(WINDOW + 1n);
      await expect(policy.finalizeSlash(id, "wash trading"))
        .to.emit(policy, "SlashSubmitted").withArgs(agent.address, 100n, evidence, "wash trading", (await ethers.getSigners())[0].address);
      expect(await receipts.reputation(agent.address)).to.equal(0n);
      expect(await bond.balanceOf("0x000000000000000000000000000000000000dEaD")).to.equal(100n);
      expect((await policy.proposals(id)).state).to.equal(4n); // Executed
    });

    it("the accused opens a dispute; upheld verdict finalizes immediately", async () => {
      await bond.transfer(agent.address, 100n);
      await bond.connect(agent).approve(await receipts.getAddress(), 100n);
      await receipts.connect(agent).deposit(100n);

      const id = await proposeId([v1, v2]);
      const defense = ethers.id("defense: those were two different integrations");
      await expect(policy.connect(agent).openDispute(id, defense))
        .to.emit(policy, "DisputeOpened").withArgs(id, defense);
      expect((await policy.proposals(id)).disputeEvidence).to.equal(defense);

      const rationale = ethers.id("ruling: the evidence stands");
      const sigs = await signed(await policy.resolutionDigest(id, true, rationale), [v2, v3]);
      await expect(policy.resolveDispute(id, true, rationale, sigs))
        .to.emit(policy, "DisputeResolved").withArgs(id, true, rationale);

      // upheld → executable now, without waiting out the window
      await policy.finalizeSlash(id, "wash trading");
      expect(await receipts.reputation(agent.address)).to.equal(0n);
      expect(await bond.balanceOf("0x000000000000000000000000000000000000dEaD")).to.equal(100n);
    });

    it("a cancelled proposal can never execute — even past the window", async () => {
      await bond.transfer(agent.address, 100n);
      await bond.connect(agent).approve(await receipts.getAddress(), 100n);
      await receipts.connect(agent).deposit(100n);

      const id = await proposeId([v1, v2]);
      await policy.connect(agent).openDispute(id, ethers.id("defense"));
      const rationale = ethers.id("ruling: the accusation was wrong");
      const sigs = await signed(await policy.resolutionDigest(id, false, rationale), [v1, v3]);
      await policy.resolveDispute(id, false, rationale, sigs);

      await expect(policy.finalizeSlash(id, "wash trading")).to.be.revertedWithCustomError(policy, "BadProposalState");
      await time.increase(WINDOW + 1n);
      await expect(policy.finalizeSlash(id, "wash trading")).to.be.revertedWithCustomError(policy, "BadProposalState");
      expect(await bond.balanceOf(agent.address)).to.equal(0n); // nothing burned — bond still sits in escrow
      expect(await receipts.reputation(agent.address)).to.equal(0n); // no tally happened here — nothing to wipe either way
    });

    it("only the accused may dispute — a defense signed by the accused is the point", async () => {
      const id = await proposeId([v1, v2]);
      await expect(policy.connect(rando).openDispute(id, ethers.id("not my fight")))
        .to.be.revertedWithCustomError(policy, "NotAgent");
    });

    it("a signed proposal is single-use — the nonce makes replays recover wrong signers", async () => {
      evidence = ethers.id("e");
      const sigs = await signed(await policy.proposalDigest(agent.address, 100n, ethers.id("wash trading"), evidence), [v1, v2]);
      await policy.proposeSlash(agent.address, 100n, "wash trading", evidence, sigs);
      await expect(policy.proposeSlash(agent.address, 100n, "wash trading", evidence, sigs)).to.be.reverted;
    });

    it("the finalized reason must match what the quorum signed", async () => {
      const id = await proposeId([v1, v2]);
      await time.increase(WINDOW + 1n);
      await expect(policy.finalizeSlash(id, "a different accusation")).to.be.revertedWithCustomError(policy, "BadInput");
    });

    it("a disputed proposal outside the window stays open — the window is for the accused", async () => {
      const id = await proposeId([v1, v2]);
      await time.increase(WINDOW + 1n); // window closes while Pending...
      await expect(policy.connect(agent).openDispute(id, ethers.id("too late")))
        .to.be.revertedWithCustomError(policy, "BadProposalState"); // ...and the accused can no longer contest
    });
  });
});
