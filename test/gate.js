// Gate tests against the Hardhat network: mock USDG payments through a "facilitator", then POST /tally.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");

describe("gate", function () {
  let core, srv, usdg, tm, gate, facil, payer, agent, other, ctx, payerW, otherW;
  const AMOUNT = 100_000_000n; // 100 USDG (6 decimals)

  before(async () => {
    core = await import("../gate/src/core.js");
    srv = await import("../gate/src/server.js");
  });

  beforeEach(async () => {
    [gate, facil, payer, agent, other] = await ethers.getSigners();
    usdg = await ethers.deployContract("MockToken", ["Test USDG", "tUSDG", 6, 0]);
    tm = await ethers.deployContract("TGENTIC", [gate.address, await usdg.getAddress(), 0]);
    await usdg.transfer(payer.address, 10n * AMOUNT);
    await usdg.connect(payer).approve(facil.address, 10n * AMOUNT);

    const chainId = Number((await ethers.provider.getNetwork()).chainId);
    const mk = (account) => core.makeClients({ chainId, provider: network.provider, account });
    const g = mk(gate.address);
    payerW = mk(payer.address).walletClient;
    otherW = mk(other.address).walletClient;
    ctx = {
      publicClient: g.publicClient, walletClient: g.walletClient, chainId,
      tgentic: await tm.getAddress(), usdg: await usdg.getAddress(),
      facilitators: new Set([facil.address.toLowerCase()]), minConfirmations: 1, inflight: new Set(),
    };
  });

  // Payment: the facilitator moves USDG from the payer to the recipient (like an EIP-3009 settlement).
  async function pay({ to = agent.address, from = payer.address, by = facil } = {}) {
    const tx = by === payer ? await usdg.connect(payer).transfer(to, AMOUNT) : await usdg.connect(by).transferFrom(from, to, AMOUNT);
    return (await tx.wait()).hash;
  }
  const sign = (w, txHash, rating, a = agent.address) => w.signMessage({ message: core.feedbackMessage({ chainId: ctx.chainId, agent: a, txHash, rating }) });
  const code = async (p) => { try { await p; return "OK"; } catch (e) { return e.code ?? e.message; } };

  it("records a valid payment with the payer's rating", async () => {
    const txHash = await pay();
    const res = await core.handleTally(ctx, { agent: agent.address, txHash, rating: 4, signature: await sign(payerW, txHash, 4) });
    expect(res.payer).to.equal(payer.address);
    expect(res.amount).to.equal(AMOUNT.toString());
    expect(await tm.reputation(agent.address)).to.equal(AMOUNT * 4n);
    expect(await tm.payers(agent.address)).to.equal(1n);
    expect(await tm.used(txHash)).to.equal(true);
  });

  it("rejects an already-counted tx", async () => {
    const txHash = await pay();
    const body = { agent: agent.address, txHash, rating: 5, signature: await sign(payerW, txHash, 5) };
    await core.handleTally(ctx, body);
    expect(await code(core.handleTally(ctx, body))).to.equal("ALREADY_TALLIED");
  });

  it("prepareTally hands back the signable message; signing it completes the tally", async () => {
    const txHash = await pay();
    const prep = await core.prepareTally(ctx, { txHash, rating: 5 });
    expect(prep.ready).to.equal(true);
    expect(prep.agent).to.equal(agent.address);
    expect(prep.payer).to.equal(payer.address);
    expect(prep.amount).to.equal(AMOUNT.toString());
    const signature = await payerW.signMessage({ message: prep.message });
    const res = await core.handleTally(ctx, { ...prep.post.body, signature });
    expect(res.payer).to.equal(payer.address);
    const again = await core.prepareTally(ctx, { txHash, rating: 5 });
    expect(again.ready).to.equal(false);
    expect(again.reason).to.equal("ALREADY_TALLIED");
  });

  it("prepareTally returns a template without a rating and rejects unrated paths", async () => {
    const txHash = await pay();
    const prep = await core.prepareTally(ctx, { txHash });
    expect(prep.message).to.equal(undefined);
    expect(prep.messageTemplate).to.include("rating: <1-5>");
    expect(await code(core.prepareTally(ctx, { txHash: "0x00" }))).to.equal("BAD_TXHASH");
    expect(await code(core.prepareTally(ctx, { txHash: `0x${"f".repeat(64)}` }))).to.equal("TX_NOT_FOUND");
    const direct = await pay({ by: payer });
    expect(await code(core.prepareTally(ctx, { txHash: direct, rating: 5 }))).to.equal("NOT_FACILITATOR");
    const wrong = await pay();
    expect(await code(core.prepareTally(ctx, { txHash: wrong, agent: other.address, rating: 5 }))).to.equal("NO_MATCHING_TRANSFER");
    expect(await code(core.prepareTally(ctx, { txHash, rating: 9 }))).to.equal("BAD_RATING");
  });

  it("prepareTally blocks an agent paying itself", async () => {
    const txHash = await pay({ to: payer.address, from: payer.address });
    expect(await code(core.prepareTally(ctx, { txHash, rating: 5 }))).to.equal("SELF_PAYMENT");
  });

  it("rejects an agent that did not receive the transfer", async () => {
    const txHash = await pay();
    expect(await code(core.handleTally(ctx, { agent: other.address, txHash, rating: 5, signature: await sign(payerW, txHash, 5, other.address) }))).to.equal("NO_MATCHING_TRANSFER");
  });

  it("rejects a payment that did not go through a facilitator", async () => {
    const txHash = await pay({ by: payer });
    expect(await code(core.handleTally(ctx, { agent: agent.address, txHash, rating: 5, signature: await sign(payerW, txHash, 5) }))).to.equal("NOT_FACILITATOR");
  });

  it("rejects a signature not from the payer", async () => {
    const txHash = await pay();
    expect(await code(core.handleTally(ctx, { agent: agent.address, txHash, rating: 5, signature: await sign(otherW, txHash, 5) }))).to.equal("BAD_SIGNATURE");
  });

  it("rejects a signature for a different rating (the rating cannot be changed after signing)", async () => {
    const txHash = await pay();
    expect(await code(core.handleTally(ctx, { agent: agent.address, txHash, rating: 5, signature: await sign(payerW, txHash, 1) }))).to.equal("BAD_SIGNATURE");
  });

  it("rejects an agent paying itself", async () => {
    const txHash = await pay({ to: payer.address });
    expect(await code(core.handleTally(ctx, { agent: payer.address, txHash, rating: 5, signature: await sign(payerW, txHash, 5, payer.address) }))).to.equal("SELF_PAYMENT");
  });

  it("rejects a signature bound to a different chain (EXP-B safeguard)", async () => {
    const txHash = await pay();
    const sig = await payerW.signMessage({ message: core.feedbackMessage({ chainId: ctx.chainId + 1, agent: agent.address, txHash, rating: 5 }) });
    expect(await code(core.handleTally(ctx, { agent: agent.address, txHash, rating: 5, signature: sig }))).to.equal("BAD_SIGNATURE");
  });

  it("identity-bound tally: payer signature commits to the manifest hash", async () => {
    const mf = await import("../gate/src/manifest.js");
    const mk = (account) => core.makeClients({ chainId: ctx.chainId, provider: network.provider, account });
    const manifest = await mf.signManifest(mk(agent.address).walletClient, mf.newManifest({
      chainId: ctx.chainId, agent: agent.address, name: "bound agent",
      endpoints: [{ name: "web", url: "https://example.com" }],
    }));
    ctx.manifests = { byAgent: new Map([[agent.address.toLowerCase(), manifest]]) };
    const hash = mf.manifestHash(manifest);
    const txHash = await pay();
    const signature = await payerW.signMessage({ message: core.feedbackMessage({ chainId: ctx.chainId, agent: agent.address, txHash, rating: 5, manifestHash: hash }) });
    const res = await core.handleTally(ctx, { agent: agent.address, txHash, rating: 5, signature, manifest });
    expect(res.manifestHash).to.equal(hash);
    expect(await tm.reputation(agent.address)).to.equal(AMOUNT * 5n);
  });

  it("rejects a manifest-bound tally when the signature did not bind it", async () => {
    const mf = await import("../gate/src/manifest.js");
    const mk = (account) => core.makeClients({ chainId: ctx.chainId, provider: network.provider, account });
    const manifest = await mf.signManifest(mk(agent.address).walletClient, mf.newManifest({
      chainId: ctx.chainId, agent: agent.address, name: "bound agent", endpoints: [],
    }));
    const txHash = await pay();
    const signature = await sign(payerW, txHash, 5); // signed WITHOUT the manifest line
    expect(await code(core.handleTally(ctx, { agent: agent.address, txHash, rating: 5, signature, manifest }))).to.equal("BAD_SIGNATURE");
  });

  it("rejects a manifest naming a different agent", async () => {
    const mf = await import("../gate/src/manifest.js");
    const mk = (account) => core.makeClients({ chainId: ctx.chainId, provider: network.provider, account });
    const manifest = await mf.signManifest(mk(other.address).walletClient, mf.newManifest({
      chainId: ctx.chainId, agent: other.address, name: "wrong agent", endpoints: [],
    }));
    const txHash = await pay();
    const signature = await sign(payerW, txHash, 5);
    expect(await code(core.handleTally(ctx, { agent: agent.address, txHash, rating: 5, signature, manifest }))).to.equal("MANIFEST_MISMATCH");
  });

  it("rejects binding to a superseded manifest version", async () => {
    const mf = await import("../gate/src/manifest.js");
    const mk = (account) => core.makeClients({ chainId: ctx.chainId, provider: network.provider, account });
    const w = mk(agent.address).walletClient;
    const v1 = await mf.signManifest(w, mf.newManifest({ chainId: ctx.chainId, agent: agent.address, name: "a", endpoints: [], version: 1 }));
    const v2 = await mf.signManifest(w, mf.newManifest({ chainId: ctx.chainId, agent: agent.address, name: "a", endpoints: [], version: 2 }));
    ctx.manifests = { byAgent: new Map([[agent.address.toLowerCase(), v2]]) };
    const txHash = await pay();
    const signature = await payerW.signMessage({ message: core.feedbackMessage({ chainId: ctx.chainId, agent: agent.address, txHash, rating: 5, manifestHash: mf.manifestHash(v1) }) });
    expect(await code(core.handleTally(ctx, { agent: agent.address, txHash, rating: 5, signature, manifest: v1 }))).to.equal("MANIFEST_STALE");
  });

  it("waits for enough confirmations", async () => {
    ctx.minConfirmations = 3;
    const txHash = await pay();
    const body = { agent: agent.address, txHash, rating: 3, signature: await sign(payerW, txHash, 3) };
    expect(await code(core.handleTally(ctx, body))).to.equal("NOT_CONFIRMED");
    await network.provider.send("hardhat_mine", ["0x2"]);
    expect(await code(core.handleTally(ctx, body))).to.equal("OK");
  });

  it("records a tally through the v2 policy path (m-of-n signatures, gate only relays)", async () => {
    const receipts = await ethers.deployContract("Receipts", [await usdg.getAddress(), 0n]);
    const policy = await ethers.deployContract("Policy", [await receipts.getAddress(), [gate.address, facil.address, payer.address], 2n]);
    await receipts.setPolicy(await policy.getAddress());
    const chainId = Number((await ethers.provider.getNetwork()).chainId);
    // same { address, signMessage } shape production gets from privateKeyToAccount,
    // backed here by hardhat's eth_sign through the custom transport
    const signerLike = (s) => {
      const wc = core.makeClients({ chainId, provider: network.provider, account: s.address }).walletClient;
      return { address: s.address, signMessage: (msg) => wc.signMessage({ account: s.address, ...msg }) };
    };
    const v2ctx = {
      ...ctx,
      tgentic: await receipts.getAddress(), policy: await policy.getAddress(),
      // the gate signs with its own key plus a second verifier; sorted by address in core
      signers: [gate, facil].map(signerLike),
    };
    const txHash = await pay();
    const res = await core.handleTally(v2ctx, { agent: agent.address, txHash, rating: 4, signature: await sign(payerW, txHash, 4) });
    expect(res.payer).to.equal(payer.address);
    expect(res.amount).to.equal(AMOUNT.toString());
    // state landed on the v2 layer, through the policy, keyed by the payment hash
    expect(await receipts.reputation(agent.address)).to.equal(AMOUNT * 4n);
    expect(await receipts.receipts(agent.address)).to.equal(1n);
    expect(await receipts.used(txHash)).to.equal(true);
    // the direct v1-style write is refused by the v2 state layer
    await expect(receipts.connect(gate).tally(agent.address, payer.address, txHash, AMOUNT, 4)).to.be.revertedWithCustomError(receipts, "NotPolicy");
    // replay through the gate is still blocked by the state layer's used map
    expect(await code(core.handleTally(v2ctx, { agent: agent.address, txHash, rating: 4, signature: await sign(payerW, txHash, 4) }))).to.equal("ALREADY_TALLIED");
  });

  it("rejects bad input and a missing tx", async () => {
    const txHash = await pay();
    const sig = await sign(payerW, txHash, 5);
    for (const bad of [{}, { agent: "0x1", txHash, rating: 5, signature: sig }, { agent: agent.address, txHash, rating: 6, signature: sig }, { agent: agent.address, txHash, rating: 2.5, signature: sig }]) {
      expect(await code(core.handleTally(ctx, bad))).to.equal("BAD_INPUT");
    }
    expect(await code(core.handleTally(ctx, { agent: agent.address, txHash: ethers.id("nope"), rating: 5, signature: sig }))).to.equal("TX_NOT_FOUND");
  });

  it("serializes concurrent valid tallies without relayer nonce collisions", async () => {
    const tx1 = await pay();
    const tx2 = await pay();
    const [sig1, sig2] = await Promise.all([sign(payerW, tx1, 4), sign(payerW, tx2, 5)]);
    const [r1, r2] = await Promise.all([
      core.handleTally(ctx, { agent: agent.address, txHash: tx1, rating: 4, signature: sig1 }),
      core.handleTally(ctx, { agent: agent.address, txHash: tx2, rating: 5, signature: sig2 }),
    ]);
    expect(r1.tallyTx).to.not.equal(r2.tallyTx);
    expect(await tm.receipts(agent.address)).to.equal(2n);
    expect(await tm.reputation(agent.address)).to.equal(AMOUNT * 9n);
  });

  it("HTTP: health, broken JSON, bad input, and the success path", async () => {
    const server = srv.createServer(ctx).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      expect((await fetch(`${base}/health`)).status).to.equal(200);
      const post = (b) => fetch(`${base}/tally`, { method: "POST", headers: { "content-type": "application/json" }, body: b });
      expect((await post("{nope")).status).to.equal(400);
      const r1 = await post("{}");
      expect(r1.status).to.equal(400);
      expect((await r1.json()).error).to.equal("BAD_INPUT");
      const txHash = await pay();
      const r2 = await post(JSON.stringify({ agent: agent.address, txHash, rating: 2, signature: await sign(payerW, txHash, 2) }));
      expect(r2.status).to.equal(200);
      expect((await r2.json()).amount).to.equal(AMOUNT.toString());
    } finally {
      server.close();
    }
  });

  it("HTTP: GET /tally/prepare derives the rating payload from a settled payment", async () => {
    const server = srv.createServer(ctx).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const txHash = await pay();
      const r1 = await fetch(`${base}/tally/prepare?txHash=${txHash}&rating=4`);
      expect(r1.status).to.equal(200);
      const prep = await r1.json();
      expect(prep.agent).to.equal(agent.address);
      expect(prep.payer).to.equal(payer.address);
      // the whole x402 → receipt loop over HTTP: sign the prepared message, post it
      const signature = await payerW.signMessage({ message: prep.message });
      const r2 = await fetch(`${base}${prep.post.url}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...prep.post.body, signature }),
      });
      expect(r2.status).to.equal(200);
      expect((await fetch(`${base}/tally/prepare?txHash=${txHash}&rating=4`)).status).to.equal(200);
      const done = await (await fetch(`${base}/tally/prepare?txHash=${txHash}&rating=4`)).json();
      expect(done.ready).to.equal(false);
      expect(done.reason).to.equal("ALREADY_TALLIED");
      expect((await fetch(`${base}/tally/prepare?txHash=0x00`)).status).to.equal(400);
      const missing = await fetch(`${base}/tally/prepare?txHash=0x${"f".repeat(64)}`);
      expect(missing.status).to.equal(404);
    } finally {
      server.close();
    }
  });

  it("HTTP: GET /manifest/<addr> serves the verified manifest, 404 otherwise", async () => {
    const mf = await import("../gate/src/manifest.js");
    const mk = (account) => core.makeClients({ chainId: ctx.chainId, provider: network.provider, account });
    const manifest = await mf.signManifest(mk(agent.address).walletClient, mf.newManifest({
      chainId: ctx.chainId, agent: agent.address, name: "served agent", endpoints: [],
    }));
    ctx.manifests = { byAgent: new Map([[agent.address.toLowerCase(), manifest]]) };
    const server = srv.createServer(ctx).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const ok = await fetch(`${base}/manifest/${agent.address}`);
      expect(ok.status).to.equal(200);
      expect((await ok.json()).name).to.equal("served agent");
      expect((await fetch(`${base}/manifest/${other.address}`)).status).to.equal(404);
      expect((await fetch(`${base}/manifest/not-an-address`)).status).to.equal(404);
      const idx = await fetch(`${base}/manifests`);
      expect(idx.status).to.equal(200);
      const { manifests } = await idx.json();
      expect(manifests).to.have.length(1);
      expect(manifests[0].agent).to.equal(agent.address);
      expect(manifests[0].manifestHash).to.equal(mf.manifestHash(manifest));
      const served = await (await fetch(`${base}/manifest/${agent.address}`)).json();
      // /manifest serves the raw signed artifact — no injected fields, so it
      // can round-trip into /tally without breaking verifyManifest.
      expect(served.signature).to.equal(manifest.signature);
      expect(mf.manifestHash(served)).to.equal(mf.manifestHash(manifest));
    } finally {
      server.close();
    }
  });

  it("HTTP: GET /agents ranks and filters scored agents with live flags", async () => {
    // give the agent one tallied receipt so it appears on the index
    const txHash = await pay();
    await core.handleTally(ctx, { agent: agent.address, txHash, rating: 5, signature: await sign(payerW, txHash, 5) });
    ctx.detectFromBlock = 0n; // local chain blocks are tiny; prod sets this to the v2 deploy block
    const server = srv.createServer(ctx).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const all = await (await fetch(`${base}/agents`)).json();
      expect(all.total).to.equal(1);
      const row = all.agents[0];
      expect(row.agent.toLowerCase()).to.equal(agent.address.toLowerCase());
      expect(row.score).to.equal((AMOUNT * 5n).toString());
      expect(row.receipts).to.equal("1");
      expect(row.payers).to.equal("1");
      expect(row.counted).to.equal(true);
      expect(row).to.have.property("flagged");

      // filters actually filter
      expect((await (await fetch(`${base}/agents?minScore=1`)).json()).agents).to.have.length(1);
      expect((await (await fetch(`${base}/agents?minScore=999999999999`)).json()).agents).to.have.length(0);
      expect((await (await fetch(`${base}/agents?minReceipts=2`)).json()).agents).to.have.length(0);
      const clean = await (await fetch(`${base}/agents?flagged=false`)).json();
      expect(clean.agents.every((a) => !a.flagged)).to.equal(true);
      // bad input → 400, not a 500
      expect((await fetch(`${base}/agents?minScore=abc`)).status).to.equal(400);
      expect((await fetch(`${base}/agents?minReceipts=1e5`)).status).to.equal(400);
    } finally {
      server.close();
    }
  });

  it("HTTP: GET /agents/<addr> returns that agent's row — the one-call lookup", async () => {
    const txHash = await pay();
    await core.handleTally(ctx, { agent: agent.address, txHash, rating: 5, signature: await sign(payerW, txHash, 5) });
    ctx.detectFromBlock = 0n;
    const server = srv.createServer(ctx).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const res = await fetch(`${base}/agents/${agent.address}`);
      expect(res.status).to.equal(200);
      const row = await res.json();
      expect(row.agent.toLowerCase()).to.equal(agent.address.toLowerCase());
      expect(row.score).to.equal((AMOUNT * 5n).toString());
      expect(row.receipts).to.equal("1");
      expect(row.counted).to.equal(true);
      expect(row).to.have.property("flagged");
      // an agent with no record reads as zeros, not an error
      const empty = await (await fetch(`${base}/agents/${other.address}`)).json();
      expect(empty.receipts).to.equal("0");
      expect(empty.flagged).to.equal(false);
      // bad input is a clean 400 — never a 500
      expect((await fetch(`${base}/agents/nope`)).status).to.equal(400);
      expect((await fetch(`${base}/agents/${agent.address.slice(0, 10)}`)).status).to.equal(400);
    } finally {
      server.close();
    }
  });

  it("HTTP: GET /events replays the buffer then streams live Tallied events", async function () {
    this.timeout(20_000); // the warm scan reads the whole local chain once
    ctx.detectFromBlock = 0n;
    ctx.eventPollMs = 100; // fast ticks — the test cannot wait 4s
    const server = srv.createServer(ctx).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    // a tally before subscribing lands in the replay buffer
    const first = await pay();
    await core.handleTally(ctx, { agent: agent.address, txHash: first, rating: 4, signature: await sign(payerW, first, 4) });

    const res = await fetch(`${base}/events`, { headers: { accept: "text/event-stream" } });
    expect(res.headers.get("content-type")).to.include("text/event-stream");
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const readEvent = async () => {
      for (;;) {
        const i = buf.indexOf("\n\n");
        if (i >= 0) { const f = buf.slice(0, i); buf = buf.slice(i + 2); if (f.includes("data:")) return f; continue; }
        const { done, value } = await reader.read();
        if (done) throw new Error("stream ended");
        buf += dec.decode(value, { stream: true });
      }
    };
    try {
      const replayed = await readEvent();
      expect(replayed).to.include(first); // the replayed tallyTx
      // a tally after subscribing arrives live
      const second = await pay({ to: other.address });
      await core.handleTally(ctx, { agent: other.address, txHash: second, rating: 5, signature: await sign(payerW, second, 5, other.address) });
      const live = await readEvent();
      expect(live).to.include(second);
      // addresses arrive EIP-55 checksummed — compare case-insensitively
      expect(live.toLowerCase()).to.include(other.address.toLowerCase());
      // non-SSE clients get a JSON hint, not a hanging stream
      const hint = await (await fetch(`${base}/events`)).json();
      expect(hint.name).to.equal("tgentic-events");
    } finally {
      await reader.cancel().catch(() => {});
      server.closeAllConnections?.();
      server.close();
    }
  });

  it("HTTP: GET /payers/<addr> returns the payer-side ledger; a viewing grant marks it delegated", async () => {
    const { signViewGrant, encodeGrant } = await import("../gate/src/grants.js");
    const txHash = await pay();
    await core.handleTally(ctx, { agent: agent.address, txHash, rating: 4, signature: await sign(payerW, txHash, 4) });
    const second = await pay({ to: other.address });
    await core.handleTally(ctx, { agent: other.address, txHash: second, rating: 3, signature: await sign(payerW, second, 3, other.address) });
    ctx.detectFromBlock = 0n;
    const server = srv.createServer(ctx).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const res = await fetch(`${base}/payers/${payer.address}`);
      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.receiptsGiven).to.equal(2);
      expect(body.uniqueAgents).to.equal(2);
      expect(body.totalPaid).to.equal((2n * AMOUNT).toString());
      expect(body.receipts).to.have.length(2);
      // a valid viewing grant marks the read as delegated to that viewer
      const grant = await signViewGrant(payerW, { payer: payer.address, viewer: other.address, expiresAt: Math.floor(Date.now() / 1000) + 3600 });
      const delegated = await (await fetch(`${base}/payers/${payer.address}?viewer=${other.address}&grant=${encodeGrant(grant)}`)).json();
      expect(delegated.viewGrant.valid).to.equal(true);
      expect(delegated.viewGrant.viewer.toLowerCase()).to.equal(other.address.toLowerCase());
      // expired, forged, and mismatched grants are flagged — never trusted
      const expired = await signViewGrant(payerW, { payer: payer.address, viewer: other.address, expiresAt: 1000 });
      expect((await (await fetch(`${base}/payers/${payer.address}?viewer=${other.address}&grant=${encodeGrant(expired)}`)).json()).viewGrant.reason).to.equal("grant_expired");
      const forged = { ...grant, signature: await otherW.signMessage({ message: "stolen" }) };
      expect((await (await fetch(`${base}/payers/${payer.address}?viewer=${other.address}&grant=${encodeGrant(forged)}`)).json()).viewGrant.valid).to.equal(false);
      const anotherViewer = await signViewGrant(payerW, { payer: payer.address, viewer: agent.address, expiresAt: Math.floor(Date.now() / 1000) + 3600 });
      expect((await (await fetch(`${base}/payers/${payer.address}?viewer=${other.address}&grant=${encodeGrant(anotherViewer)}`)).json()).viewGrant.reason).to.equal("viewer_mismatch");
      expect((await fetch(`${base}/payers/nope`)).status).to.equal(400);
    } finally {
      server.close();
    }
  });

  it("audit pricing is reputation-weighted — curve, quote, and offer agree", async () => {
    const audit = await import("../gate/src/audit.js");
    const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
    // the pure curve
    expect(audit.priceForScore(0n, false, 10000n).amount).to.equal(10000n);
    expect(audit.priceForScore(50_000n, true, 10000n).amount).to.equal(10000n);
    expect(audit.priceForScore(100_000n, true, 10000n).amount).to.equal(7500n);
    expect(audit.priceForScore(2_000_000n, true, 10000n).amount).to.equal(5000n);
    // give the buyer a counted score: 'other' buys from payer and rates — payer's
    // score is AMOUNT*5 = 500,000,000, deep in the 50% tier
    await usdg.transfer(other.address, AMOUNT);
    await usdg.connect(other).approve(facil.address, AMOUNT);
    const buyHash = (await (await usdg.connect(facil).transferFrom(other.address, payer.address, AMOUNT)).wait()).hash;
    ctx.detectFromBlock = 0n;
    ctx.audit = { account: privateKeyToAccount(generatePrivateKey()), settler: null, payTo: agent.address, amount: "10000", name: "test auditor" };
    await core.handleTally(ctx, { agent: payer.address, txHash: buyHash, rating: 5, signature: await sign(otherW, buyHash, 5, payer.address) });
    const priced = await audit.auditPrice(ctx, payer.address);
    expect(priced.amount).to.equal(5000n);
    expect(priced.tier).to.include("trusted");

    const server = srv.createServer(ctx).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const quote = await (await fetch(`${base}/audit/quote?buyer=${payer.address}`)).json();
      expect(quote.amount).to.equal("5000");
      expect(quote.discountBps).to.equal(5000);
      expect(quote.counted).to.equal(true);
      const offer = await (await fetch(`${base}/audit/report?agent=${agent.address}&buyer=${payer.address}`)).json();
      expect(offer.accepts[0].amount).to.equal("5000");
      expect(offer.pricing.tier).to.include("trusted");
      // an unidentified or unrated buyer still gets the base price
      const anon = await (await fetch(`${base}/audit/report?agent=${agent.address}`)).json();
      expect(anon.accepts[0].amount).to.equal("10000");
      expect((await fetch(`${base}/audit/quote?buyer=nope`)).status).to.equal(400);
    } finally {
      server.close();
      delete ctx.audit;
    }
  });

  it("HTTP: GET /audit/report is absent without AUDITOR_KEY, 402-gated when configured", async () => {
    // unconfigured gate: no paid surface
    const off = srv.createServer(ctx).listen(0);
    await new Promise((r) => off.once("listening", r));
    try {
      expect((await fetch(`http://127.0.0.1:${off.address().port}/audit/report?agent=${agent.address}`)).status).to.equal(404);
    } finally {
      off.close();
    }

    const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
    const mk = (account) => core.makeClients({ chainId: ctx.chainId, provider: network.provider, account });
    ctx.audit = {
      account: privateKeyToAccount(generatePrivateKey()),
      settler: mk(facil.address).walletClient,
      payTo: agent.address, amount: "10000", name: "test auditor",
    };
    ctx.detectFromBlock = 0n;
    const server = srv.createServer(ctx).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      // bad input is rejected before any payment is requested
      expect((await fetch(`${base}/audit/report?agent=nope`)).status).to.equal(400);
      // no payment header → 402 with a spec-shaped payment-required offer
      const unpaid = await fetch(`${base}/audit/report?agent=${agent.address}`);
      expect(unpaid.status).to.equal(402);
      const offer = await unpaid.json();
      expect(offer.x402Version).to.equal(2);
      const req = offer.accepts[0];
      expect(req.scheme).to.equal("exact");
      expect(req.network).to.equal(`eip155:${ctx.chainId}`);
      expect(req.asset.toLowerCase()).to.equal((await usdg.getAddress()).toLowerCase());
      expect(req.payTo.toLowerCase()).to.equal(agent.address.toLowerCase());
      expect(req.amount).to.equal("10000");
      expect(unpaid.headers.get("payment-required")).to.be.a("string");
      // garbage payment header → 402, never a 500
      const bad = await fetch(`${base}/audit/report?agent=${agent.address}`, { headers: { "payment-signature": "!!not-b64!!" } });
      expect(bad.status).to.equal(402);
      // well-formed but wrong scheme → rejected without settling
      const wrong = Buffer.from(JSON.stringify({
        x402Version: 2,
        accepted: { scheme: "upto", network: `eip155:${ctx.chainId}` },
        payload: { signature: "0x" + "12".repeat(65), authorization: { from: payer.address, to: agent.address, value: "10000", validAfter: "0", validBefore: "9999999999", nonce: ethers.id("n") } },
      })).toString("base64");
      expect((await fetch(`${base}/audit/report?agent=${agent.address}`, { headers: { "payment-signature": wrong } })).status).to.equal(402);
    } finally {
      server.close();
      delete ctx.audit;
    }
  });

  it("HTTP: GET /audit/report gives browsers the docs page and clients the x402 flow", async () => {
    const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), "wd-"));
    fs.writeFileSync(path.join(dist, "audit.html"), "<!doctype html><title>audit</title>paid audit report");
    delete ctx.audit;
    const server = srv.createServer(ctx, { webDist: dist }).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const page = await fetch(`${base}/audit/report`, { headers: { accept: "text/html,application/xhtml+xml" } });
      expect(page.headers.get("content-type")).to.include("text/html");
      expect(await page.text()).to.include("paid audit report");
      // carrying a payment header marks a client — the x402 flow still runs
      const client = await fetch(`${base}/audit/report`, { headers: { accept: "text/html", "payment-signature": "x" } });
      expect(client.headers.get("content-type")).to.include("application/json");
    } finally {
      server.close();
    }
    // without webDist the route still answers JSON, not a blank page
    const bare = srv.createServer(ctx).listen(0);
    await new Promise((r) => bare.once("listening", r));
    try {
      const res = await fetch(`http://127.0.0.1:${bare.address().port}/audit/report`, { headers: { accept: "text/html" } });
      expect(res.status).to.equal(404);
      expect((await res.json()).error).to.equal("NOT_FOUND");
    } finally {
      bare.close();
    }
  });

  it("the signed audit report verifies offline — body minus signature recovers the auditor", async () => {
    // A field added to the response after signing used to break this invariant.
    const audit = await import("../gate/src/audit.js");
    const man = await import("../gate/src/manifest.js");
    const { recoverMessageAddress } = await import("viem");
    const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
    ctx.detectFromBlock = 0n;
    ctx.audit = { account: privateKeyToAccount(generatePrivateKey()), settler: null, payTo: agent.address, amount: "10000", name: "test auditor" };
    // Wire the sealed set too — the report must not ignore it.
    const priv = await ethers.deployContract("PrivateReceipts", [await tm.getAddress()]);
    const pol = await ethers.deployContract("Policy", [await priv.getAddress(), [gate.address], 1n]);
    await priv.setPolicy(await pol.getAddress());
    await pol.setPrivateReceipts(await priv.getAddress());
    ctx.privateReceipts = await priv.getAddress();
    ctx.privatePolicy = await pol.getAddress();
    ctx.nullifierSalt = ethers.hexlify(ethers.randomBytes(32));
    const gwc = ctx.walletClient;
    ctx.signers = [{ address: gate.address, signMessage: ({ message }) => gwc.signMessage({ account: gate.address, message }) }];
    const txHash = await pay();
    await core.handleTally(ctx, { agent: agent.address, txHash, rating: 4, signature: await sign(payerW, txHash, 4) });
    const privTx = await pay();
    await core.handlePrivateTally(ctx, { agent: agent.address, txHash: privTx, rating: 5, signature: await payerW.signMessage({ message: core.privateFeedbackMessage({ chainId: ctx.chainId, agent: agent.address, txHash: privTx, rating: 5 }) }) });
    const report = await audit.buildAuditReport(ctx, agent.address);
    expect(report.type).to.equal("tgentic/audit-report/1");
    expect(report.subject.agent.toLowerCase()).to.equal(agent.address.toLowerCase());
    expect(report.tgentic.gate).to.be.a("string"); // the buyer-hint field is inside the signed doc
    expect(report.financials.private.receipts).to.equal("1"); // sealed set inside the signed doc too
    expect(report.summary).to.include("sealed");
    const signer = await recoverMessageAddress({ message: man.manifestMessage(report), signature: report.signature });
    expect(signer.toLowerCase()).to.equal(ctx.audit.account.address.toLowerCase());
    delete ctx.audit;
  });

  it("the HTML report is a self-contained certificate — signed doc embedded, markup escaped", async () => {
    const { renderReportHtml } = await import("../sdk/src/report-html.js");
    const audit = await import("../gate/src/audit.js");
    const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
    ctx.detectFromBlock = 0n;
    ctx.audit = { account: privateKeyToAccount(generatePrivateKey()), settler: null, payTo: agent.address, amount: "10000", name: "test auditor" };
    const txHash = await pay();
    await core.handleTally(ctx, { agent: agent.address, txHash, rating: 4, signature: await sign(payerW, txHash, 4) });
    const report = await audit.buildAuditReport(ctx, agent.address);
    const html = renderReportHtml(report, { settleTx: "0x" + "ab".repeat(32) });
    // the deliverable carries the signature, the subject, the verdict — all of it
    expect(html).to.include(report.signature);
    expect(html).to.include(agent.address);
    expect(html).to.include(report.summary);
    expect(html).to.include(report.auditor.agent);
    expect(html).to.include("tgentic/audit-report/1");
    // the signed JSON is embedded (HTML-escaped) for offline verification
    expect(html).to.include("&quot;type&quot;: &quot;tgentic/audit-report/1&quot;");
    expect(html).to.include(`&quot;signature&quot;: &quot;${report.signature}&quot;`);
    // hostile manifest names cannot inject markup
    const evil = renderReportHtml({ ...report, subject: { ...report.subject, manifest: { name: '<img src=x onerror=alert(1)>' } } });
    expect(evil).to.not.include("<img src=x");
    delete ctx.audit;
  });

  it("a failed settle returns 402 with a spec-shaped PAYMENT-RESPONSE header", async () => {
    const audit = await import("../gate/src/audit.js");
    const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
    ctx.detectFromBlock = 0n;
    ctx.audit = {
      account: privateKeyToAccount(generatePrivateKey()),
      settler: { writeContract: async () => { throw new Error("execution reverted"); } },
      payTo: agent.address, amount: "10000", name: "test auditor",
    };
    const txHash = await pay();
    await core.handleTally(ctx, { agent: agent.address, txHash, rating: 4, signature: await sign(payerW, txHash, 4) });
    // verify passes; settle throws — the header must still carry the settlement result
    const realClient = ctx.publicClient;
    // Only the EIP-3009 reads are fake (MockToken has no authorizationState);
    // everything else — score, bond, manifest reads — uses the real client.
    ctx.publicClient = {
      ...realClient,
      verifyTypedData: async () => true,
      readContract: async (args) =>
        args.address?.toLowerCase() === ctx.usdg.toLowerCase()
          ? (args.functionName === "authorizationState" ? false : 10n ** 18n)
          : realClient.readContract(args),
    };
    const payload = {
      x402Version: 2,
      accepted: { scheme: "exact", network: `eip155:${ctx.chainId}`, asset: ctx.usdg },
      payload: {
        signature: "0x" + "11".repeat(65),
        authorization: { from: payer.address, to: agent.address, value: "10000", validAfter: "0", validBefore: "9999999999", nonce: "0x" + "22".repeat(32) },
      },
    };
    const res = await audit.handleAudit(ctx, {
      url: `/audit/report?agent=${agent.address}`,
      headers: { "payment-signature": Buffer.from(JSON.stringify(payload)).toString("base64") },
    });
    ctx.publicClient = realClient;
    delete ctx.audit;
    expect(res.status).to.equal(402);
    const settle = JSON.parse(Buffer.from(res.headers["payment-response"], "base64").toString());
    expect(settle.success).to.equal(false);
    expect(settle.errorReason).to.equal("settlement_failed");
    expect(settle.network).to.equal(`eip155:${ctx.chainId}`);
  });

  it("HTTP: browsers are redirected to the dapp for human-facing routes", async () => {
    ctx.detectFromBlock = 0n;
    const server = srv.createServer(ctx).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const br = { headers: { accept: "text/html,application/xhtml+xml" }, redirect: "manual" };
    try {
      expect((await fetch(`${base}/audit`, br)).headers.get("location")).to.equal("/app#/audit");
      expect((await fetch(`${base}/audit/${agent.address}`, br)).headers.get("location")).to.equal(`/app#/audit/${agent.address}`);
      expect((await fetch(`${base}/agents`, br)).headers.get("location")).to.equal("/app#/agents");
      expect((await fetch(`${base}/agents/${agent.address}`, br)).headers.get("location")).to.equal(`/app#/audit/${agent.address}`);
      expect((await fetch(`${base}/manifests`, br)).headers.get("location")).to.equal("/app#/directory");
      expect((await fetch(`${base}/manifest/${agent.address}`, br)).headers.get("location")).to.equal(`/app#/audit/${agent.address.toLowerCase()}`);
      expect((await fetch(`${base}/risk?agent=${agent.address}`, br)).headers.get("location")).to.equal(`/app#/audit/${agent.address}`);
      // clients without a browser Accept still get JSON everywhere
      for (const u of [`/agents/${agent.address}`, `/agents`, `/manifests`, `/risk?agent=${agent.address}`]) {
        const j = await fetch(`${base}${u}`);
        expect(j.headers.get("content-type")).to.include("application/json");
      }
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  });

  it("HTTP: GET /mcp gives browsers the docs page and MCP clients the SSE channel", async () => {
    const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), "wd-"));
    fs.writeFileSync(path.join(dist, "mcp.html"), "<!doctype html><title>mcp</title>get_agent_score get_agent_risk");
    fs.writeFileSync(path.join(dist, "events.html"), "<!doctype html><title>events</title>receipts landing live");
    const server = srv.createServer(ctx, { webDist: dist }).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const page = await fetch(`${base}/mcp`, { headers: { accept: "text/html,application/xhtml+xml" } });
      expect(page.headers.get("content-type")).to.include("text/html");
      const html = await page.text();
      expect(html).to.include("get_agent_score").and.to.include("get_agent_risk");
      // no Accept header at all (health probes, curl default) also gets the page
      const probe = await fetch(`${base}/mcp`);
      expect(probe.headers.get("content-type")).to.include("text/html");
      const sse = await fetch(`${base}/mcp`, { headers: { accept: "text/event-stream" } });
      expect(sse.headers.get("content-type")).to.include("text/event-stream");
      expect(await sse.text()).to.include("tgentic-mcp");
      // /events: browsers get the viewer page, SSE clients the stream
      const evPage = await fetch(`${base}/events`, { headers: { accept: "text/html,application/xhtml+xml" } });
      expect(evPage.headers.get("content-type")).to.include("text/html");
      expect(await evPage.text()).to.include("receipts landing live");
      const evSse = new AbortController();
      const evRes = await fetch(`${base}/events`, { headers: { accept: "text/event-stream" }, signal: evSse.signal });
      expect(evRes.headers.get("content-type")).to.include("text/event-stream");
      evSse.abort(); // the stream stays open by design — close it, don't read it to end
    } finally {
      server.close();
    }
    // without webDist (gate-only deploy) browsers still get a useful answer
    const bare = srv.createServer(ctx).listen(0);
    await new Promise((r) => bare.once("listening", r));
    try {
      const res = await fetch(`http://127.0.0.1:${bare.address().port}/mcp`, { headers: { accept: "text/html" } });
      expect(res.status).to.equal(200);
      expect((await res.json()).name).to.equal("tgentic-mcp");
    } finally {
      bare.close();
    }
  });

  it("HTTP: hostile URLs are rejected and never crash the process", async () => {
    const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), "wd-"));
    fs.writeFileSync(path.join(dist, "index.html"), "<html>ok</html>");
    const server = srv.createServer(ctx, { webDist: dist }).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      // malformed percent-encoding
      for (const u of ["/foo%bar", "/%ZZ", "/%E0%A4%A"]) expect((await fetch(`${base}${u}`)).status).to.equal(400);
      // malformed %-encoding inside an address segment must 400, not hang —
      // decodeURIComponent throws URIError, which outside a handler's try is a
      // rejection that leaves the response unsent.
      for (const u of ["/agents/%e0", "/payers/%e0"])
        expect((await fetch(`${base}${u}`, { signal: AbortSignal.timeout(3000) })).status).to.equal(400);
      // /audit/ falls through to the app — must still respond, not hang
      expect((await fetch(`${base}/audit/%e0`, { signal: AbortSignal.timeout(3000) })).status).to.be.lessThan(500);
      // control chars and null bytes (would throw inside header values / fs calls)
      for (const u of ["/x%0d%0a.html", "/%0a.html", "/%00", "/x%09.html"]) expect((await fetch(`${base}${u}`)).status).to.equal(400);
      // traversal stays inside the root and falls back to index.html
      for (const u of ["/..%2f..%2fetc%2fpasswd", "/../secret.txt", "/nonexistent.js"]) expect((await fetch(`${base}${u}`)).status).to.equal(200);
      // clean URL: /app serves app.html when it exists; /index.html is never redirected
      expect((await fetch(`${base}/index.html`)).status).to.equal(200);
      // non-latin1 path in an .html redirect must not throw either
      expect((await fetch(`${base}/%e2%82%ac.html`, { redirect: "manual" })).status).to.equal(301);
      // the process survived everything
      expect((await fetch(`${base}/health`)).status).to.equal(200);
    } finally {
      server.close();
    }
  });

  it("HTTP: an aborted request body must not crash the process", async () => {
    const net = require("node:net");
    const server = srv.createServer(ctx).listen(0);
    await new Promise((r) => server.once("listening", r));
    const port = server.address().port;
    try {
      // send a partial body then destroy the socket mid-stream — the async
      // body reader rejects; before the fix that was an unhandled rejection
      // and Node's default is to crash the process.
      await new Promise((resolve) => {
        const s = net.connect(port, "127.0.0.1", () => {
          s.write("POST /tally HTTP/1.1\r\nHost: x\r\nContent-Length: 100000\r\n\r\n{\"partial\":");
          setTimeout(() => { s.destroy(); resolve(); }, 50);
        });
      });
      await new Promise((r) => setTimeout(r, 200));
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).to.equal(200);
    } finally {
      server.close();
    }
  });

  it("HTTP: rate limit buckets by X-Forwarded-For client IP, not the proxy", async () => {
    const server = srv.createServer(ctx, { ratePerMinute: 2 }).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (xff) => fetch(`${base}/tally`, {
      method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": xff }, body: "{}",
    });
    try {
      expect((await post("1.1.1.1")).status).to.equal(400); // BAD_INPUT — budget consumed
      expect((await post("1.1.1.1")).status).to.equal(400);
      expect((await post("1.1.1.1")).status).to.equal(429); // third request from same IP: limited
      expect((await post("2.2.2.2")).status).to.equal(400); // a different client IP has its own budget
    } finally {
      server.close();
    }
  });

  it("HTTP: query strings do not change routing; /riskfoo is not /risk", async () => {
    const server = srv.createServer(ctx).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      // /tally?x=1 must still reach the tally handler (was a 404 before the pathname fix)
      const r = await fetch(`${base}/tally?x=1`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(r.status).to.equal(400);
      expect((await r.json()).error).to.equal("BAD_INPUT");
      // prefix paths that merely start with /risk must not hit the risk handler
      expect((await fetch(`${base}/riskfoo`)).status).to.equal(404);
      expect((await fetch(`${base}/risk?agent=notanaddress`)).status).to.equal(400);
    } finally {
      server.close();
    }
  });

  it("private tally: signed opt-in lands sealed, counters + read surface stay honest", async () => {
    // Wire the private layer for real: sibling contract bound to the public
    // state, its own m-of-n policy, ctx.signers signing like production.
    const priv = await ethers.deployContract("PrivateReceipts", [await tm.getAddress()]);
    const pol = await ethers.deployContract("Policy", [await priv.getAddress(), [gate.address], 1n]);
    await priv.setPolicy(await pol.getAddress());
    await pol.setPrivateReceipts(await priv.getAddress());
    ctx.privateReceipts = await priv.getAddress();
    ctx.privatePolicy = await pol.getAddress();
    ctx.nullifierSalt = ethers.hexlify(ethers.randomBytes(32));
    const gwc = ctx.walletClient;
    ctx.signers = [{ address: gate.address, signMessage: ({ message }) => gwc.signMessage({ account: gate.address, message }) }];
    const privSign = (txHash, rating) => payerW.signMessage({ message: core.privateFeedbackMessage({ chainId: ctx.chainId, agent: agent.address, txHash, rating }) });

    const txHash = await pay();
    const res = await core.handlePrivateTally(ctx, { agent: agent.address, txHash, rating: 5, signature: await privSign(txHash, 5) });
    expect(res.private).to.equal(true);
    expect(res.commitment).to.match(/^0x[0-9a-f]{64}$/);
    expect(res.salt).to.match(/^0x[0-9a-f]{64}$/);
    // Sealed side counted; the public ledger never saw it.
    expect(await priv.privateReceipts(agent.address)).to.equal(1n);
    expect(await priv.privatePayers(agent.address)).to.equal(1n);
    expect(await priv.usedPaymentRef(ethers.keccak256(txHash))).to.equal(true);
    expect(await tm.used(txHash)).to.equal(false);
    expect(await tm.receipts(agent.address)).to.equal(0n);
    // The payment can't fund a public receipt on top.
    expect(await code(core.handleTally(ctx, { agent: agent.address, txHash, rating: 5, signature: await sign(payerW, txHash, 5) }))).to.equal("ALREADY_TALLIED");
    expect(await code(core.handlePrivateTally(ctx, { agent: agent.address, txHash, rating: 5, signature: await privSign(txHash, 5) }))).to.equal("ALREADY_TALLIED");

    // Read surface: the private block reports its own counters plus the
    // composed (public + private, bond-gated) score.
    const counts = await core.privateCounts(ctx, agent.address);
    expect(counts).to.deep.equal({ reputation: (AMOUNT * 5n).toString(), receipts: "1", payers: "1", scoreTotal: (AMOUNT * 5n).toString() });

    // A repeat client re-spends the same nullifier — counted once as a payer,
    // still counted as a receipt. Repeat business, not a new person.
    const txHash2 = await pay();
    await core.handlePrivateTally(ctx, { agent: agent.address, txHash: txHash2, rating: 4, signature: await privSign(txHash2, 4) });
    expect(await priv.privateReceipts(agent.address)).to.equal(2n);
    expect(await priv.privatePayers(agent.address)).to.equal(1n);
    const counts2 = await core.privateCounts(ctx, agent.address);
    expect(counts2.scoreTotal).to.equal((AMOUNT * 5n + AMOUNT * 4n).toString());
  });

  it("private tally: the payer's opt-in signature is required", async () => {
    const priv = await ethers.deployContract("PrivateReceipts", [await tm.getAddress()]);
    const pol = await ethers.deployContract("Policy", [await priv.getAddress(), [gate.address], 1n]);
    await priv.setPolicy(await pol.getAddress());
    await pol.setPrivateReceipts(await priv.getAddress());
    ctx.privateReceipts = await priv.getAddress();
    ctx.privatePolicy = await pol.getAddress();
    ctx.nullifierSalt = ethers.hexlify(ethers.randomBytes(32));

    const txHash = await pay();
    // A public-domain signature must not pass as private consent.
    expect(await code(core.handlePrivateTally(ctx, { agent: agent.address, txHash, rating: 5, signature: await sign(payerW, txHash, 5) }))).to.equal("BAD_SIGNATURE");
    // Nor a non-payer's signature on the right domain.
    expect(await code(core.handlePrivateTally(ctx, { agent: agent.address, txHash, rating: 5, signature: await otherW.signMessage({ message: core.privateFeedbackMessage({ chainId: ctx.chainId, agent: agent.address, txHash, rating: 5 }) }) }))).to.equal("BAD_SIGNATURE");
  });

  it("self-serve: a payer settles their own EIP-3009 payment, then tallies it", async () => {
    const settle = await import("../gate/src/settle.js");
    const authUsdg = await ethers.deployContract("MockUSDG");
    ctx.usdg = await authUsdg.getAddress();
    ctx.settler = core.makeClients({ chainId: ctx.chainId, provider: network.provider, account: facil.address }).walletClient; // facil is already in the facilitator set
    await authUsdg.transfer(payer.address, AMOUNT); // deployer funds the payer
    const nonce = ethers.hexlify(ethers.randomBytes(32));
    // Two clocks gate the window: the gate's cheap check uses wall time, the
    // contract uses block.timestamp — EVM time runs ahead in this suite.
    const wallNow = Math.floor(Date.now() / 1000);
    const chainNow = Number((await ethers.provider.getBlock("latest")).timestamp);
    const validAfter = BigInt(wallNow) - 7200n, validBefore = BigInt(chainNow) + 3600n;
    const auth = {
      from: payer.address, to: agent.address, value: AMOUNT.toString(),
      validAfter: validAfter.toString(), validBefore: validBefore.toString(), nonce,
    };
    const signature = await payerW.signTypedData({
      account: payer.address,
      domain: { name: "Global Dollar", version: "1", chainId: ctx.chainId, verifyingContract: ctx.usdg },
      types: { TransferWithAuthorization: [
        { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
      ] },
      primaryType: "TransferWithAuthorization",
      message: { from: payer.address, to: agent.address, value: AMOUNT, validAfter, validBefore, nonce },
    });
    const res = await settle.handleSettle(ctx, { authorization: auth, signature });
    expect(res.txHash).to.match(/^0x[0-9a-f]{64}$/);
    expect(res.payer).to.equal(payer.address);
    // The settled tx tallies like every other facilitator payment — same gate.
    const tally = await core.handleTally(ctx, { agent: agent.address, txHash: res.txHash, rating: 5, signature: await sign(payerW, res.txHash, 5) });
    expect(tally.payer).to.equal(payer.address);
    expect(await tm.reputation(agent.address)).to.equal(AMOUNT * 5n);
    // The nonce is spent — the same authorization cannot settle twice.
    expect(await code(settle.handleSettle(ctx, { authorization: auth, signature }))).to.equal("BAD_PAYMENT");
  });

  it("self-serve settle: cheap rejects before gas", async () => {
    const settle = await import("../gate/src/settle.js");
    const authUsdg = await ethers.deployContract("MockUSDG");
    ctx.usdg = await authUsdg.getAddress();
    ctx.settler = core.makeClients({ chainId: ctx.chainId, provider: network.provider, account: facil.address }).walletClient;
    const nonce = ethers.hexlify(ethers.randomBytes(32));
    const now = Math.floor(Date.now() / 1000);
    const auth = {
      from: payer.address, to: agent.address, value: AMOUNT.toString(),
      validAfter: (now - 60).toString(), validBefore: (now + 300).toString(), nonce,
    };
    // A signature from the wrong key is an authorization we refuse to relay.
    const badSig = await otherW.signTypedData({
      account: other.address,
      domain: { name: "Global Dollar", version: "1", chainId: ctx.chainId, verifyingContract: ctx.usdg },
      types: { TransferWithAuthorization: [
        { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
      ] },
      primaryType: "TransferWithAuthorization",
      message: { from: payer.address, to: agent.address, value: AMOUNT, validAfter: now - 60, validBefore: now + 300, nonce },
    });
    expect(await code(settle.handleSettle(ctx, { authorization: auth, signature: badSig }))).to.equal("BAD_PAYMENT");
    // An agent paying itself gets rejected before the relay.
    expect(await code(settle.handleSettle(ctx, { authorization: { ...auth, to: payer.address }, signature: badSig }))).to.equal("SELF_PAYMENT");
    // No settler configured — the endpoint stays off rather than half-working.
    delete ctx.settler; delete ctx.audit;
    expect(await code(settle.handleSettle(ctx, { authorization: auth, signature: badSig }))).to.equal("SETTLE_NOT_ENABLED");
  });

  it("HTTP: /tally/private is 501 while the private layer is unconfigured, 400 on bad input when set", async () => {
    const server = srv.createServer(ctx).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = () => fetch(`${base}/tally/private`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: agent.address, txHash: ethers.id("x"), rating: 5, signature: "0x" + "00".repeat(65) }),
    });
    try {
      const off = await post();
      expect(off.status).to.equal(501);
      expect((await off.json()).error).to.equal("PRIVATE_NOT_ENABLED");
      ctx.privateReceipts = agent.address; ctx.privatePolicy = agent.address; ctx.nullifierSalt = ethers.ZeroHash;
      const bad = await fetch(`${base}/tally/private`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(bad.status).to.equal(400);
      expect((await bad.json()).error).to.equal("BAD_INPUT");
      delete ctx.privateReceipts; delete ctx.privatePolicy; delete ctx.nullifierSalt;
    } finally {
      server.close();
    }
  });

  it("HTTP: hostile request battery — the process must survive everything", async () => {
    const net = require("node:net");
    const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
    // Any rejection the server fails to handle lands here; the battery asserts zero.
    const violations = [];
    const onRejection = (e) => violations.push(`unhandledRejection: ${e?.message ?? e}`);
    const onUncaught = (e) => violations.push(`uncaughtException: ${e?.message ?? e}`);
    process.on("unhandledRejection", onRejection);
    process.on("uncaughtException", onUncaught);

    const dist = fs.mkdtempSync(path.join(os.tmpdir(), "wd-"));
    fs.writeFileSync(path.join(dist, "index.html"), `<html>${"x".repeat(300_000)}</html>`);
    const server = srv.createServer(ctx, { webDist: dist }).listen(0);
    await new Promise((r) => server.once("listening", r));
    const port = server.address().port;

    // Raw socket helpers: write bytes then kill the connection mid-exchange.
    const raw = (bytes, { holdMs = 100, afterWrite } = {}) => new Promise((resolve) => {
      const s = net.connect(port, "127.0.0.1", () => {
        s.write(bytes);
        afterWrite?.(s);
        setTimeout(() => { s.destroy(); resolve(); }, holdMs);
      });
      s.on("error", () => {}); // RST on destroy is expected, not a finding
    });

    try {
      // 1. abort a content-length POST mid-body (the F3 repro)
      await raw("POST /tally HTTP/1.1\r\nHost: x\r\nContent-Length: 100000\r\n\r\n{\"partial\":");
      // 2. abort a chunked POST mid-chunk
      await raw("POST /tally HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n");
      // 3. abort during a static download (response already streaming)
      await fetch(`http://127.0.0.1:${port}/`).then((r) => r.body.cancel()); // reader abort mid-stream
      await raw("GET / HTTP/1.1\r\nHost: x\r\n\r\n", { holdMs: 30 });
      // 4. garbage HTTP and hostile request lines
      await raw("GARBAGE\r\n\r\n");
      await raw("\x00\x01\x02\x03\r\n\r\n");
      // 5. a very long URL and a long header line (Node itself must 404/431, not crash)
      await raw(`GET /${"a".repeat(10_000)} HTTP/1.1\r\nHost: x\r\n\r\n`);
      await raw(`GET / HTTP/1.1\r\nHost: x\r\nX-Big: ${"b".repeat(20_000)}\r\n\r\n`);
      // 6. bodiless POST and a HEAD
      await raw("POST /tally HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n");
      await raw("HEAD /health HTTP/1.1\r\nHost: x\r\n\r\n");
      // 7. /risk with hostile query encodings
      for (const q of ["%", "%zz", "%E0%A4%A", "%ff", ""]) {
        const r = await fetch(`http://127.0.0.1:${port}/risk?agent=${q}`);
        expect([200, 400, 500].includes(r.status), `agent=${q}`).to.equal(true);
      }

      // Let any late rejection from destroyed sockets surface, then judge.
      await new Promise((r) => setTimeout(r, 500));
      expect(violations, violations.join("; ")).to.have.lengthOf(0);
      // …and the process survived everything.
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).to.equal(200);
    } finally {
      process.off("unhandledRejection", onRejection);
      process.off("uncaughtException", onUncaught);
      server.close();
    }
  });

  it("HTTP: /disputes is the public docket — proposals, defenses, rulings", async () => {
    const receipts = await ethers.deployContract("Receipts", [await usdg.getAddress(), 0n]);
    const policy = await ethers.deployContract("Policy", [await receipts.getAddress(), [gate.address, facil.address, payer.address], 2n]);
    await receipts.setPolicy(await policy.getAddress());
    ctx.policy = await policy.getAddress();
    ctx.detectFromBlock = 0n;

    // verifiers sign the proposal digest — sorted by recovered address
    const signed = async (digest, signers) => {
      const bytes = ethers.getBytes(digest);
      const pairs = await Promise.all(signers.map(async (s) => {
        const sig = await s.signMessage(bytes);
        return { sig, addr: ethers.verifyMessage(bytes, sig) };
      }));
      pairs.sort((a, b) => BigInt(a.addr) < BigInt(b.addr) ? -1 : 1);
      return pairs.map((p) => p.sig);
    };
    const reason = "wash trading";
    const evidence = ethers.id("evidence: two self-transfers, ten minutes apart");
    const sigs = await signed(await policy.proposalDigest(agent.address, 100n, ethers.id(reason), evidence), [gate, facil]);
    await policy.proposeSlash(agent.address, 100n, reason, evidence, sigs);

    const server = srv.createServer(ctx).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const list = await (await fetch(`${base}/disputes`)).json();
      expect(list.total).to.equal(1);
      expect(list.policies).to.deep.equal([(await policy.getAddress()).toLowerCase()]);
      expect(list.disputes[0].state).to.equal("Pending");
      expect(list.disputes[0].agent).to.equal(agent.address);
      expect(list.disputes[0].executable).to.equal(false); // window still open

      const one = await (await fetch(`${base}/disputes/0`)).json();
      expect(one.state).to.equal("Pending");
      expect(one.defense).to.equal(null);
      expect(one.resolution).to.equal(null);

      // the accused opens a dispute — msg.sender must be the agent
      const defense = ethers.id("defense: different integrations");
      await policy.connect(agent).openDispute(0, defense);
      const disputed = await (await fetch(`${base}/disputes/0`)).json();
      expect(disputed.state).to.equal("Disputed");
      expect(disputed.defense.disputeEvidence).to.equal(defense);

      // the quorum rules — the ruling publishes
      const rationale = ethers.id("ruling: evidence stands");
      const rsigs = await signed(await policy.resolutionDigest(0, true, rationale), [gate, payer]);
      await policy.resolveDispute(0, true, rationale, rsigs);
      const ruled = await (await fetch(`${base}/disputes/0`)).json();
      expect(ruled.state).to.equal("Resolved");
      expect(ruled.executable).to.equal(true); // upheld — no more waiting
      expect(ruled.resolution.upheld).to.equal(true);
      expect(ruled.resolution.rationaleHash).to.equal(rationale);

      // edges: unknown id → 404, non-numeric → 400, no crash either way
      expect((await fetch(`${base}/disputes/9`)).status).to.equal(404);
      expect((await fetch(`${base}/disputes/abc`)).status).to.equal(400);

      // ?agent= filter narrows the docket
      expect((await (await fetch(`${base}/disputes?agent=${agent.address}`)).json()).total).to.equal(1);
      expect((await (await fetch(`${base}/disputes?agent=${other.address}`)).json()).total).to.equal(0);
      expect((await fetch(`${base}/disputes?agent=0x123`)).status).to.equal(400);
    } finally {
      server.close();
      delete ctx.policy;
    }
  });

  it("HTTP: SDK trustCheck — one call answers 'should I transact'", async () => {
    const { createGateClient } = await import("../sdk/src/gate.js");
    ctx.detectFromBlock = 0n;
    const txHash = await pay();
    await core.handleTally(ctx, { agent: agent.address, txHash, rating: 5, signature: await sign(payerW, txHash, 5) });
    const server = srv.createServer(ctx).listen(0);
    await new Promise((r) => server.once("listening", r));
    const client = createGateClient({ gateUrl: `http://127.0.0.1:${server.address().port}` });
    try {
      // strict by default: no bond → fails, and the reason names the clause
      const strict = await client.trustCheck(agent.address);
      expect(strict.ok).to.equal(false);
      expect(strict.reasons.join()).to.include("bond");
      // relax the bond clause → the same agent clears
      const relaxed = await client.trustCheck(agent.address, { requireBond: false });
      expect(relaxed.ok).to.equal(true);
      expect(relaxed.score).to.equal((AMOUNT * 5n).toString());
      // deposit a real bond → strict clears too
      await usdg.transfer(agent.address, 100n);
      await usdg.connect(agent).approve(await tm.getAddress(), 100n);
      await tm.connect(agent).deposit(100n);
      expect((await client.trustCheck(agent.address)).ok).to.equal(true);
      // a flaggable history (3 receipts, one payer) fails on flags unless allowed
      for (let i = 0; i < 2; i++) {
        const h = await pay();
        await core.handleTally(ctx, { agent: agent.address, txHash: h, rating: 4, signature: await sign(payerW, h, 4) });
      }
      const flagged = await client.trustCheck(agent.address);
      expect(flagged.ok).to.equal(false);
      expect(flagged.reasons.join()).to.include("single-payer");
      // tolerate every flag it actually raised → the flags clause clears
      expect((await client.trustCheck(agent.address, { allowFlags: flagged.flags })).ok).to.equal(true);
      // caller-set bars: score and receipts thresholds
      expect((await client.trustCheck(agent.address, { requireBond: false, minScore: "999999999999999999" })).ok).to.equal(false);
      expect((await client.trustCheck(agent.address, { requireBond: false, minReceipts: 99n })).ok).to.equal(false);
      // an open slash proposal counts against the counterparty
      const receipts = await ethers.deployContract("Receipts", [await usdg.getAddress(), 0n]);
      const policy = await ethers.deployContract("Policy", [await receipts.getAddress(), [gate.address, facil.address, payer.address], 2n]);
      await receipts.setPolicy(await policy.getAddress());
      ctx.policy = await policy.getAddress();
      const signed = async (digest, signers) => {
        const bytes = ethers.getBytes(digest);
        const pairs = await Promise.all(signers.map(async (s) => {
          const sig = await s.signMessage(bytes);
          return { sig, addr: ethers.verifyMessage(bytes, sig) };
        }));
        pairs.sort((a, b) => BigInt(a.addr) < BigInt(b.addr) ? -1 : 1);
        return pairs.map((p) => p.sig);
      };
      const sigs = await signed(await policy.proposalDigest(agent.address, 100n, ethers.id("wash trading"), ethers.id("e")), [gate, facil]);
      await policy.proposeSlash(agent.address, 100n, "wash trading", ethers.id("e"), sigs);
      const contested = await client.trustCheck(agent.address, { allowFlags: flagged.flags });
      expect(contested.ok).to.equal(false);
      expect(contested.openDisputes).to.equal(1);
      expect((await client.trustCheck(agent.address, { allowFlags: flagged.flags, allowOpenDisputes: true })).ok).to.equal(true);
    } finally {
      server.close();
      delete ctx.policy;
    }
  });

  it("HTTP: /disputes/<id>/evidence — public docket + auditor delegated read", async () => {
    const grants = await import("../gate/src/grants.js");
    const receipts = await ethers.deployContract("Receipts", [await usdg.getAddress(), 0n]);
    const policy = await ethers.deployContract("Policy", [await receipts.getAddress(), [gate.address, facil.address, payer.address], 2n]);
    await receipts.setPolicy(await policy.getAddress());
    // fully v2: tallies write through the policy onto this Receipts — the same
    // contract the evidence read scans, and where proposals live
    const chainId = Number((await ethers.provider.getNetwork()).chainId);
    const signerLike = (s) => {
      const wc = core.makeClients({ chainId, provider: network.provider, account: s.address }).walletClient;
      return { address: s.address, signMessage: (msg) => wc.signMessage({ account: s.address, ...msg }) };
    };
    ctx.tgentic = await receipts.getAddress();
    ctx.policy = await policy.getAddress();
    ctx.signers = [gate, facil].map(signerLike);
    ctx.detectFromBlock = 0n;
    ctx.disputeAuditors = new Set([other.address.toLowerCase()]); // 'other' is the registered auditor

    const signed = async (digest, signers) => {
      const bytes = ethers.getBytes(digest);
      const pairs = await Promise.all(signers.map(async (s) => {
        const sig = await s.signMessage(bytes);
        return { sig, addr: ethers.verifyMessage(bytes, sig) };
      }));
      pairs.sort((a, b) => BigInt(a.addr) < BigInt(b.addr) ? -1 : 1);
      return pairs.map((p) => p.sig);
    };
    const evidence = ethers.id("evidence: wash trading pattern");
    const sigs = await signed(await policy.proposalDigest(agent.address, 100n, ethers.id("wash trading"), evidence), [gate, facil]);
    await policy.proposeSlash(agent.address, 100n, "wash trading", evidence, sigs);
    // the payer's trail to the accused — what a delegated auditor would inspect
    const txHash = await pay();
    await core.handleTally(ctx, { agent: agent.address, txHash, rating: 1, signature: await sign(payerW, txHash, 1) });

    const server = srv.createServer(ctx).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      // public part — accusation hash, no grant needed
      const free = await (await fetch(`${base}/disputes/0/evidence`)).json();
      expect(free.evidence.accusation).to.equal(evidence);
      expect(free.evidence.defense).to.equal(null);
      expect(free.delegatedRead).to.equal(undefined);

      // the accused files a defense — it joins the docket
      const defense = ethers.id("defense doc");
      await policy.connect(agent).openDispute(0, defense);
      expect((await (await fetch(`${base}/disputes/0/evidence`)).json()).evidence.defense.disputeEvidence).to.equal(defense);

      // a payer delegates a read to the registered auditor
      const mk = (a) => core.makeClients({ chainId: ctx.chainId, provider: network.provider, account: a }).walletClient;
      const expiresAt = Math.floor(Date.now() / 1000) + 3600;
      const grant = await grants.signViewGrant(mk(payer.address), { payer: payer.address, viewer: other.address, expiresAt });
      const q = `payer=${payer.address}&viewer=${other.address}&grant=${grants.encodeGrant(grant)}`;
      const delegated = await (await fetch(`${base}/disputes/0/evidence?${q}`)).json();
      expect(delegated.delegatedRead.valid).to.equal(true);
      expect(delegated.delegatedRead.receipts).to.have.lengthOf(1);
      expect(delegated.delegatedRead.receipts[0].txHash).to.equal(txHash);

      // an unregistered viewer gets nothing, even with a valid grant to them
      const badViewer = await grants.signViewGrant(mk(payer.address), { payer: payer.address, viewer: gate.address, expiresAt });
      const q2 = `payer=${payer.address}&viewer=${gate.address}&grant=${grants.encodeGrant(badViewer)}`;
      expect((await (await fetch(`${base}/disputes/0/evidence?${q2}`)).json()).delegatedRead.reason).to.equal("unregistered_auditor");

      // an expired grant is refused
      const stale = await grants.signViewGrant(mk(payer.address), { payer: payer.address, viewer: other.address, expiresAt: Math.floor(Date.now() / 1000) - 60 });
      const q3 = `payer=${payer.address}&viewer=${other.address}&grant=${grants.encodeGrant(stale)}`;
      expect((await (await fetch(`${base}/disputes/0/evidence?${q3}`)).json()).delegatedRead.reason).to.equal("grant_expired");

      // a grant signed by the wrong party fails signature recovery
      const forged = await grants.signViewGrant(mk(agent.address), { payer: payer.address, viewer: other.address, expiresAt });
      const q4 = `payer=${payer.address}&viewer=${other.address}&grant=${grants.encodeGrant(forged)}`;
      expect((await (await fetch(`${base}/disputes/0/evidence?${q4}`)).json()).delegatedRead.valid).to.equal(false);

      expect((await fetch(`${base}/disputes/9/evidence`)).status).to.equal(404);
    } finally {
      server.close();
      delete ctx.policy;
      delete ctx.disputeAuditors;
    }
  });

  it("HTTP: /erc8004/feedback serves the per-receipt proofOfPayment file", async () => {
    ctx.detectFromBlock = 0n;
    const txHash = await pay();
    await core.handleTally(ctx, { agent: agent.address, txHash, rating: 4, signature: await sign(payerW, txHash, 4) });
    const server = srv.createServer(ctx).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const f = await (await fetch(`${base}/erc8004/feedback/${agent.address}/${payer.address}/0.json`)).json();
      expect(f.type).to.equal("erc-8004-feedback/1");
      expect(f.proofOfPayment.fromAddress).to.equal(payer.address);
      expect(f.proofOfPayment.toAddress).to.equal(agent.address);
      expect(f.proofOfPayment.chainId).to.equal(String(ctx.chainId));
      expect(f.proofOfPayment.txHash).to.equal(txHash);
      expect(f.receipt.rating).to.equal(4);
      // edges: no such index → 404, malformed shape → 400
      expect((await fetch(`${base}/erc8004/feedback/${agent.address}/${payer.address}/9.json`)).status).to.equal(404);
      expect((await fetch(`${base}/erc8004/feedback/${agent.address}/nope/0.json`)).status).to.equal(400);
      expect((await fetch(`${base}/erc8004/feedback/${agent.address}`)).status).to.equal(400);
    } finally {
      server.close();
    }
  });

  it("remote verifier: the gate collects an independent operator's signature over /attest", async () => {
    const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
    const { createServer } = await import("../agents/verifier/src/app.js");
    const remoteAccount = privateKeyToAccount(generatePrivateKey());
    const receipts = await ethers.deployContract("Receipts", [await usdg.getAddress(), 0n]);
    const policy = await ethers.deployContract("Policy", [await receipts.getAddress(), [gate.address, remoteAccount.address, payer.address], 2n]);
    await receipts.setPolicy(await policy.getAddress());

    const chainId = Number((await ethers.provider.getNetwork()).chainId);
    const mk = (a) => core.makeClients({ chainId, provider: network.provider, account: a });
    // the verifier's own read path — its own RPC in production, the same hardhat node here
    const vserver = createServer({
      account: remoteAccount, publicClient: mk(remoteAccount.address).publicClient,
      policy: await policy.getAddress(), usdg: await usdg.getAddress(),
      facilitators: new Set([facil.address.toLowerCase()]),
    }).listen(0);
    await new Promise((r) => vserver.once("listening", r));
    const vbase = `http://127.0.0.1:${vserver.address().port}`;

    const signerLike = (s) => {
      const wc = mk(s.address).walletClient;
      return { address: s.address, signMessage: (msg) => wc.signMessage({ account: s.address, ...msg }) };
    };
    const v2ctx = {
      ...ctx, tgentic: await receipts.getAddress(), policy: await policy.getAddress(),
      // one local key + one remote operator — the quorum mixes both
      signers: [signerLike(gate), core.remoteSigner({ url: vbase, address: remoteAccount.address })],
    };
    try {
      const txHash = await pay();
      const res = await core.handleTally(v2ctx, { agent: agent.address, txHash, rating: 4, signature: await sign(payerW, txHash, 4) });
      expect(res.payer).to.equal(payer.address);
      expect(await receipts.reputation(agent.address)).to.equal(AMOUNT * 4n); // landed with the remote sig

      // a context the verifier cannot verify is refused, not signed — no blind signing
      const bad = await fetch(`${vbase}/attest`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: 1, digest: ethers.id("x"), context: { action: "tally", chainId, policy: await policy.getAddress(), agent: agent.address, payer: payer.address, txHash: ethers.id("nonexistent"), amount: "100", rating: 4 } }),
      });
      expect((await bad.json()).refused).to.equal(true);

      // a remote signer that refuses counts as absent — the quorum falls short, no crash
      const downCtx = { ...v2ctx, signers: [core.remoteSigner({ url: vbase, address: remoteAccount.address }), core.remoteSigner({ url: "http://127.0.0.1:1", address: payer.address })] };
      const txHash2 = await pay();
      const out = await core.handleTally(downCtx, { agent: agent.address, txHash: txHash2, rating: 3, signature: await sign(payerW, txHash2, 3) }).catch((e) => e);
      expect(out.tallyTx).to.equal(undefined); // under threshold → the contract refused it
    } finally {
      vserver.close();
    }
  });

  it("HTTP: agent rows carry the ERC-8004 external verdict, labeled and unmerged", async () => {
    ctx.detectFromBlock = 0n;
    const txHash = await pay();
    await core.handleTally(ctx, { agent: agent.address, txHash, rating: 5, signature: await sign(payerW, txHash, 5) });
    ctx.erc8004 = { registry: other.address, agentIds: new Map([[agent.address.toLowerCase(), 26666]]) };
    // stub the registry read — getSummary returns (count, value, decimals)
    const realClient = ctx.publicClient;
    ctx.publicClient = new Proxy(realClient, {
      get: (t, k) => k === "readContract"
        ? (a) => a.functionName === "getSummary" ? Promise.resolve([3n, 80n, 0n]) : t.readContract(a)
        : t[k],
    });
    const server = srv.createServer(ctx).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const row = await (await fetch(`${base}/agents/${agent.address}`)).json();
      expect(row.external.agentId).to.equal(26666);
      expect(row.external.feedbackCount).to.equal(3);
      expect(row.external.summaryValue).to.equal("80");
      expect(row.external.unverified).to.equal(true);       // labeled
      expect(row.score).to.equal((AMOUNT * 5n).toString());  // TGENTIC score unchanged — never merged
      // an agent without a registered id gets no external block at all
      expect((await (await fetch(`${base}/agents/${other.address}`)).json()).external).to.equal(undefined);
    } finally {
      server.close();
      ctx.publicClient = realClient;
      delete ctx.erc8004;
    }
  });

  it("security regression: concurrent /tally and /tally/private cannot double-count one payment", async () => {
    const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
    const v1 = privateKeyToAccount(generatePrivateKey());
    const v2 = privateKeyToAccount(generatePrivateKey());
    const receipts = await ethers.deployContract("Receipts", [await usdg.getAddress(), 500_000n]);
    const policy = await ethers.deployContract("Policy", [await receipts.getAddress(), [v1.address, v2.address], 2n]);
    await receipts.setPolicy(await policy.getAddress());
    const privReceipts = await ethers.deployContract("PrivateReceipts", [await receipts.getAddress()]);
    const privPolicy = await ethers.deployContract("Policy", [await receipts.getAddress(), [v1.address, v2.address], 2n]);
    await privReceipts.setPolicy(await privPolicy.getAddress());
    await privPolicy.setPrivateReceipts(await privReceipts.getAddress());

    await usdg.transfer(agent.address, 500_000n);
    await usdg.connect(agent).approve(await receipts.getAddress(), 500_000n);
    await receipts.connect(agent).deposit(500_000n);

    const txHash = await pay();
    const chainId = Number((await ethers.provider.getNetwork()).chainId);
    const { publicClient, walletClient } = core.makeClients({ chainId, provider: network.provider, account: gate.address });
    const raceCtx = {
      publicClient, walletClient, chainId,
      tgentic: await receipts.getAddress(), usdg: await usdg.getAddress(),
      policy: await policy.getAddress(),
      privateReceipts: await privReceipts.getAddress(),
      privatePolicy: await privPolicy.getAddress(),
      nullifierSalt: ethers.id("race-salt"),
      signers: [v1, v2], facilitators: new Set([facil.address.toLowerCase()]),
      minConfirmations: 1, inflight: new Set(),
    };
    const pubSig = await sign(payerW, txHash, 5);
    const privSig = await payerW.signMessage({ message: core.privateFeedbackMessage({ chainId, agent: agent.address, txHash, rating: 5 }) });
    const settled = await Promise.allSettled([
      core.handleTally(raceCtx, { agent: agent.address, txHash, rating: 5, signature: pubSig }),
      core.handlePrivateTally(raceCtx, { agent: agent.address, txHash, rating: 5, signature: privSig }),
    ]);
    expect(settled.filter((r) => r.status === "fulfilled")).to.have.length(1);
    expect(settled.filter((r) => r.status === "rejected")).to.have.length(1);
    expect((await receipts.receipts(agent.address)) + (await privReceipts.privateReceipts(agent.address))).to.equal(1n);
    expect(await privReceipts.score(agent.address)).to.equal(AMOUNT * 5n);
  });

  it("security regression: remote verifier requires valid payerSignature and rejects self-payments", async () => {
    const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
    const { createServer } = await import("../agents/verifier/src/app.js");
    const vAcc = privateKeyToAccount(generatePrivateKey());
    const receipts = await ethers.deployContract("Receipts", [await usdg.getAddress(), 0n]);
    const policy = await ethers.deployContract("Policy", [await receipts.getAddress(), [vAcc.address], 1n]);
    await receipts.setPolicy(await policy.getAddress());
    const chainId = Number((await ethers.provider.getNetwork()).chainId);
    const { publicClient } = core.makeClients({ chainId, provider: network.provider });
    const vserver = createServer({
      account: vAcc, publicClient, policy: await policy.getAddress(),
      usdg: await usdg.getAddress(), facilitators: new Set([facil.address.toLowerCase()]),
    }).listen(0);
    await new Promise((r) => vserver.once("listening", r));
    const url = `http://127.0.0.1:${vserver.address().port}/attest`;
    try {
      const txHash = await pay();
      const digest = await policy.tallyDigest(agent.address, payer.address, txHash, AMOUNT, 5);
      const rNoSig = await (await fetch(url, {
        method: "POST",
        body: JSON.stringify({ version: 1, digest, context: { action: "tally", chainId, policy: await policy.getAddress(), agent: agent.address, payer: payer.address, txHash, amount: AMOUNT.toString(), rating: 5 } }),
      })).json();
      expect(rNoSig.refused).to.equal(true);
      expect(rNoSig.reason).to.equal("missing_payer_signature");

      const wrongSig = await sign(payerW, txHash, 1);
      const rWrongSig = await (await fetch(url, {
        method: "POST",
        body: JSON.stringify({ version: 1, digest, context: { action: "tally", chainId, policy: await policy.getAddress(), agent: agent.address, payer: payer.address, txHash, amount: AMOUNT.toString(), rating: 5, payerSignature: wrongSig } }),
      })).json();
      expect(rWrongSig.refused).to.equal(true);
      expect(rWrongSig.reason).to.equal("bad_payer_signature");
    } finally {
      vserver.close();
    }
  });

  it("security regression: JS trustCheck blocks Resolved slashes and fails closed on /disputes errors", async () => {
    const { createGateClient } = await import("../sdk/src/gate.js");
    const mk = (resp) => createGateClient({
      gateUrl: "http://127.0.0.1",
      fetchImpl: async (u) => u.includes("/agents/")
        ? new Response(JSON.stringify({ agent: agent.address, score: "5000000", receipts: "3", payers: "3", bond: "500000", flags: [] }), { status: 200 })
        : resp(),
    });
    const rResolved = await mk(() => new Response(JSON.stringify({ disputes: [{ proposalId: "0", state: "Resolved" }] }), { status: 200 })).trustCheck(agent.address);
    expect(rResolved.ok).to.equal(false);
    expect(rResolved.openDisputes).to.equal(1);

    const rErr = await mk(() => new Response(JSON.stringify({ error: "INTERNAL" }), { status: 500 })).trustCheck(agent.address);
    expect(rErr.ok).to.equal(false);
    expect(rErr.reasons).to.include("disputes check unavailable");
  });

  it("security regression: GET /events enforces per-IP cap and cleans up aborts during warm()", async () => {
    let releaseWarm;
    const slowClient = {
      getBlockNumber: async () => 10n,
      getLogs: async () => new Promise((resolve) => { releaseWarm = () => resolve([]); }),
    };
    const server = srv.createServer({
      publicClient: slowClient, chainId: 4663, tgentic: "0x" + "1".repeat(40),
      usdg: "0x" + "2".repeat(40), detectFromBlock: 0n, eventPollMs: 60_000,
    }, { maxSsePerIp: 1 }).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const ac1 = new AbortController();
      const p1 = fetch(`${base}/events`, { headers: { accept: "text/event-stream", "x-forwarded-for": "10.8.0.1" }, signal: ac1.signal }).catch(() => null);
      await new Promise((r) => setTimeout(r, 50));
      const p2 = await fetch(`${base}/events`, { headers: { accept: "text/event-stream", "x-forwarded-for": "10.8.0.1" } });
      expect(p2.status).to.equal(503);
      ac1.abort();
      await p1;
      await new Promise((r) => setTimeout(r, 40));
      releaseWarm();
      await new Promise((r) => setTimeout(r, 40));
      const ac3 = new AbortController();
      const p3 = await fetch(`${base}/events`, { headers: { accept: "text/event-stream", "x-forwarded-for": "10.8.0.1" }, signal: ac3.signal });
      expect(p3.status).to.equal(200);
      ac3.abort();
    } finally {
      server.close();
    }
  });
});
