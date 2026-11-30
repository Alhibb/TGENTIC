// Step 6: signed agent manifest — sign, verify, tamper detection, delegated keys.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { createWalletClient, custom } = require("viem");

describe("agent manifest", function () {
  let mf, wallet;
  const walletOf = (account) =>
    createWalletClient({ account, chain: { id: 31337, name: "hardhat" }, transport: custom(network.provider) });

  before(async () => {
    mf = await import("../gate/src/manifest.js");
  });

  beforeEach(async () => {
    [wallet] = await ethers.getSigners();
  });

  const base = (agent) => mf.newManifest({
    chainId: 31337, agent, agentId: 26520,
    name: "TGENTIC reference agent",
    endpoints: [{ name: "web", url: "https://www.tgentic.xyz/app" }],
  });

  it("round-trips: sign by the agent wallet, verify offline", async () => {
    const w = walletOf(wallet.address);
    const signed = await mf.signManifest(w, base(wallet.address));
    const res = await mf.verifyManifest(signed);
    expect(res.ok).to.equal(true);
    expect(res.signer).to.equal(wallet.address.toLowerCase());
  });

  it("canonical message is stable across key order", async () => {
    const m = base(wallet.address);
    const shuffled = Object.fromEntries(Object.entries(m).reverse());
    expect(mf.manifestMessage(shuffled)).to.equal(mf.manifestMessage(m));
  });

  it("rejects a manifest signed by an unrelated key", async () => {
    const [, stranger] = await ethers.getSigners();
    const w = walletOf(stranger.address);
    const signed = await mf.signManifest(w, base(wallet.address)); // claims wallet's agent
    const res = await mf.verifyManifest(signed);
    expect(res.ok).to.equal(false);
    expect(res.errors[0]).to.include("signingKey");
  });

  it("rejects tampered content after signing", async () => {
    const w = walletOf(wallet.address);
    const signed = await mf.signManifest(w, base(wallet.address));
    signed.name = "different name — tampered";
    const res = await mf.verifyManifest(signed);
    expect(res.ok).to.equal(false);
  });

  it("rejects a forged manifest where a stranger self-declares their key in signingKeys", async () => {
    const [, attacker] = await ethers.getSigners();
    const w = walletOf(attacker.address);
    const m = { ...base(wallet.address), signingKeys: [attacker.address] };
    const signed = await mf.signManifest(w, m);
    const res = await mf.verifyManifest(signed);
    expect(res.ok).to.equal(false);
    expect(res.errors[0]).to.include("signingKey");
  });

  it("accepts a delegated signingKey only with sequential rotation and blocks version-skip / revoked keys", async () => {
    const [, delegate, delegate2, attacker] = await ethers.getSigners();
    const v1 = await mf.signManifest(
      walletOf(wallet.address),
      { ...base(wallet.address), version: 1, signingKeys: [wallet.address, delegate.address] },
    );
    const v2 = await mf.signManifest(
      walletOf(delegate.address),
      { ...base(wallet.address), version: 2, name: "rotated", signingKeys: [delegate2.address] },
    );
    const v3 = await mf.signManifest(
      walletOf(delegate2.address),
      { ...base(wallet.address), version: 3, name: "rotated-2", signingKeys: [delegate2.address] },
    );
    // Standalone v2 signed by delegate fails without a verified predecessor; null opts does not throw.
    expect((await mf.verifyManifest(v2, null)).ok).to.equal(false);
    // With verified v1 as predecessor, sequential v2 succeeds.
    const res = await mf.verifyManifest(v2, { previous: v1 });
    expect(res.ok).to.equal(true);
    expect(res.signer).to.equal(delegate.address.toLowerCase());
    // Version-skip (e.g. v1 -> v3 or huge version) is rejected.
    const vSkip = await mf.signManifest(walletOf(delegate.address), { ...base(wallet.address), version: 3, signingKeys: [delegate.address] });
    expect((await mf.verifyManifest(vSkip, { previous: v1 })).ok).to.equal(false);
    // Multi-hop chain [v1, v2, v3] succeeds, while revoked `delegate` cannot sign v3.
    const chainOk = await mf.verifyManifestChain([v1, v2, v3]);
    expect(chainOk.ok).to.equal(true);
    expect(chainOk.signer).to.equal(delegate2.address.toLowerCase());
    const v3ByRevoked = await mf.signManifest(walletOf(delegate.address), { ...base(wallet.address), version: 3, signingKeys: [delegate.address] });
    expect((await mf.verifyManifestChain([v1, v2, v3ByRevoked])).ok).to.equal(false);
    // Forged predecessor cannot authorize an attacker.
    const fakePrev = await mf.signManifest(walletOf(attacker.address), { ...base(wallet.address), version: 1, signingKeys: [attacker.address] });
    const fakeV2 = await mf.signManifest(walletOf(attacker.address), { ...base(wallet.address), version: 2, signingKeys: [attacker.address] });
    expect((await mf.verifyManifest(fakeV2, { previous: fakePrev })).ok).to.equal(false);
  });

  it("rejects a delegated key NOT listed in the manifest", async () => {
    const [, stranger] = await ethers.getSigners();
    const w = walletOf(stranger.address);
    const signed = await mf.signManifest(w, base(wallet.address));
    expect((await mf.verifyManifest(signed)).ok).to.equal(false);
  });

  it("validateManifest flags bad shape and unsafe integer versions", () => {
    expect(mf.validateManifest({})).to.not.have.length(0);
    expect(mf.validateManifest({ ...base(wallet.address), version: 0 })).to.include("version must be a positive safe integer");
    expect(mf.validateManifest({ ...base(wallet.address), version: 1e300 })).to.include("version must be a positive safe integer");
    expect(mf.validateManifest({ ...base(wallet.address), endpoints: [{ name: "x", url: "ftp://nope" }] })[0]).to.include("http");
  });

  describe("key rotation — resolveManifests", () => {
    const versioned = (agent, version, signingKeys) =>
      mf.newManifest({ ...base(agent), version, signingKeys: signingKeys ?? [agent] });

    it("accepts a v2 signed by the key v1 authorized", async () => {
      const [, newKey] = await ethers.getSigners();
      const v1 = await mf.signManifest(walletOf(wallet.address), versioned(wallet.address, 1));
      // v1 authorized agent+its keys (default [agent]); v2 rotates in newKey,
      // signed by the still-authorized agent key.
      const v2 = await mf.signManifest(walletOf(wallet.address), versioned(wallet.address, 2, [newKey.address]));
      const { current, chain, errors } = await mf.resolveManifests([v2, v1]); // unordered input
      expect(errors).to.have.length(0);
      expect(current.version).to.equal(2);
      expect(chain.map((c) => c.ok)).to.deep.equal([true, true]);
    });

    it("drops a v2 signed by a key v1 never authorized", async () => {
      const [, stranger] = await ethers.getSigners();
      const v1 = await mf.signManifest(walletOf(wallet.address), versioned(wallet.address, 1));
      // The forged v2 fails standalone too — self-declared signingKeys do not
      // authorize themselves (H1). The chain rule is a second, independent gate.
      const forged = await mf.signManifest(walletOf(stranger.address), versioned(wallet.address, 2, [stranger.address]));
      expect((await mf.verifyManifest(forged)).ok).to.equal(false);
      const { current, errors } = await mf.resolveManifests([v1, forged]);
      expect(current.version).to.equal(1); // chain stops at the trusted tip
      expect(errors[0]).to.include("previously authorized");
    });

    it("full rotation: v2 authorizes newKey, v3 is signed by newKey alone", async () => {
      const [, newKey] = await ethers.getSigners();
      const v1 = await mf.signManifest(walletOf(wallet.address), versioned(wallet.address, 1));
      const v2 = await mf.signManifest(walletOf(wallet.address), versioned(wallet.address, 2, [newKey.address]));
      // After rotation the agent key is no longer declared — only newKey signs v3.
      const v3 = await mf.signManifest(walletOf(newKey.address), versioned(wallet.address, 3, [newKey.address]));
      const { current, errors } = await mf.resolveManifests([v1, v2, v3]);
      expect(errors).to.have.length(0);
      expect(current.version).to.equal(3);
    });

    it("retired delegated keys lose authority; the agent key itself never does", async () => {
      const [, oldDelegate, newKey] = await ethers.getSigners();
      // v1: agent delegates to oldDelegate. v2: the root key rotates the set
      // to newKey (rotation decisions belong to the root — a delegate can only
      // sign manifests that still list it). v3 signed by the retired
      // oldDelegate must not extend the chain.
      const v1 = await mf.signManifest(walletOf(wallet.address), versioned(wallet.address, 1, [oldDelegate.address]));
      const v2 = await mf.signManifest(walletOf(wallet.address), versioned(wallet.address, 2, [newKey.address]));
      const stale = await mf.signManifest(walletOf(oldDelegate.address), versioned(wallet.address, 3, [oldDelegate.address]));
      const res = await mf.resolveManifests([v1, v2, stale]);
      expect(res.current.version).to.equal(2);
      expect(res.errors[0]).to.include("previously authorized");
      // …but the agent address anchors the identity forever — it is the
      // recovery path if a delegated key goes rogue.
      const recovery = await mf.signManifest(walletOf(wallet.address), versioned(wallet.address, 3, [wallet.address]));
      const res2 = await mf.resolveManifests([v1, v2, recovery]);
      expect(res2.errors).to.have.length(0);
      expect(res2.current.version).to.equal(3);
    });

    it("manifestHash is stable and changes with content", async () => {
      const a = await mf.signManifest(walletOf(wallet.address), versioned(wallet.address, 1));
      const b = await mf.signManifest(walletOf(wallet.address), versioned(wallet.address, 2));
      expect(mf.manifestHash(a)).to.match(/^0x[0-9a-f]{64}$/);
      expect(mf.manifestHash(a)).to.not.equal(mf.manifestHash(b));
      expect(mf.manifestHash(a)).to.equal(mf.manifestHash({ ...a, signature: "0x00" })); // sig-independent
    });

    it("loadManifestStore preserves delegated-key rotation while rejecting unanchored forgeries", async () => {
      const fs = require("node:fs");
      const os = require("node:os");
      const path = require("node:path");
      const [, delegate, attacker] = await ethers.getSigners();
      const v1 = await mf.signManifest(walletOf(wallet.address), versioned(wallet.address, 1, [wallet.address, delegate.address]));
      const v2 = await mf.signManifest(walletOf(delegate.address), versioned(wallet.address, 2, [delegate.address]));
      const forged = await mf.signManifest(walletOf(attacker.address), versioned("0x9999999999999999999999999999999999999999", 1, [attacker.address]));
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tgentic-mf-store-"));
      try {
        fs.writeFileSync(path.join(tmp, "01-v1.json"), JSON.stringify(v1));
        fs.writeFileSync(path.join(tmp, "02-v2.json"), JSON.stringify(v2));
        fs.writeFileSync(path.join(tmp, "03-forged.json"), JSON.stringify(forged));
        const store = await mf.loadManifestStore(tmp);
        expect(store.byAgent.get(wallet.address.toLowerCase()).version).to.equal(2);
        expect(store.byAgent.has("0x9999999999999999999999999999999999999999")).to.equal(false);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  });

  it("the deployed image builds gate/manifests from the canonical manifests/", () => {
    const fs = require("node:fs");
    // gate/manifests/ is gone — the Dockerfile assembles it from the single
    // source at build time, so drift between two committed copies is impossible.
    expect(fs.existsSync("gate/manifests")).to.equal(false);
    const dockerfile = fs.readFileSync("Dockerfile", "utf8");
    expect(dockerfile).to.include("COPY manifests ./gate/manifests");
    expect(fs.readFileSync(".gitignore", "utf8")).to.include("gate/manifests");
    expect(fs.readdirSync("manifests").filter((f) => f.endsWith(".json")).length).to.be.greaterThan(0);
  });
});
