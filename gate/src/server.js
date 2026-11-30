import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { getAddress } from "viem";
import { GateError, handleTally, handlePrivateTally, prepareTally, privateCounts } from "./core.js";
import { assessAgent, computeFlags, DEFAULT_FROM_BLOCK, LOG_BLOCK_RANGE } from "./heuristics.js";
import { handleMcp, MAX_BATCH } from "./mcp.js";
import { manifestHash } from "./manifest.js";
import { handleAudit, auditPrice, PRICE_TIERS } from "./audit.js";
import { handleSettle } from "./settle.js";
import { verifyViewGrant, decodeGrant } from "./grants.js";

const MAX_BODY = 4096;
const MAX_BUCKETS = 10_000;

const talliedEvents = [
  { type: "event", name: "Tallied", inputs: [
    { type: "address", name: "agent", indexed: true },
    { type: "address", name: "payer", indexed: true },
    { type: "bytes32", name: "txHash", indexed: true },
    { type: "uint256", name: "amount" },
    { type: "uint8", name: "rating" },
  ] },
];
const receiptsAbi = [
  { type: "function", name: "score", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "reputation", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "receipts", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "payers", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "bond", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "minBond", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
];

// Step 9 dispute flow — proposals live on the Policy contract(s), not on
// Receipts. ctx.policy is the public-line policy, ctx.privatePolicy the sealed
// one; a deployment may have either, both, or a policy old enough to lack the
// functions entirely (proposals() reverts → treated as "no proposals").
const SLASH_STATES = ["Pending", "Disputed", "Resolved", "Cancelled", "Executed"];
const slashProposedEvent = { type: "event", name: "SlashProposed", inputs: [
  { type: "uint256", name: "proposalId", indexed: true },
  { type: "address", name: "agent", indexed: true },
  { type: "uint256", name: "amount" },
  { type: "bytes32", name: "evidenceHash" },
  { type: "uint64", name: "executeAfter" },
] };
const disputeOpenedEvent = { type: "event", name: "DisputeOpened", inputs: [
  { type: "uint256", name: "proposalId", indexed: true },
  { type: "bytes32", name: "disputeEvidence", indexed: true },
] };
const disputeResolvedEvent = { type: "event", name: "DisputeResolved", inputs: [
  { type: "uint256", name: "proposalId", indexed: true },
  { type: "bool", name: "upheld" },
  { type: "bytes32", name: "rationaleHash", indexed: true },
] };
const proposalAbi = [
  { type: "function", name: "proposals", stateMutability: "view", inputs: [{ name: "id", type: "uint256" }], outputs: [
    { name: "agent", type: "address" }, { name: "amount", type: "uint256" },
    { name: "reasonHash", type: "bytes32" }, { name: "evidenceHash", type: "bytes32" },
    { name: "disputeEvidence", type: "bytes32" }, { name: "proposedAt", type: "uint64" },
    { name: "state", type: "uint8" },
  ] },
];

// Step 10.1: the outside world's verdict — ERC-8004 getSummary on the official
// ReputationRegistry, filtered to our payer set (the spec's clientAddresses).
const reputation8004Abi = [
  { type: "function", name: "getSummary", stateMutability: "view", inputs: [
    { name: "agentId", type: "uint256" }, { name: "clientAddresses", type: "address[]" },
    { name: "tag1", type: "string" }, { name: "tag2", type: "string" }],
    outputs: [{ name: "count", type: "uint64" }, { name: "summaryValue", type: "int128" }, { name: "summaryValueDecimals", type: "uint8" }] },
];

const policiesOf = (ctx) => [...new Set([ctx.policy, ctx.privatePolicy].filter(Boolean).map((a) => a.toLowerCase()))];

/** proposals(id) on one policy; null when the id doesn't exist or the
 *  contract is too old to have the function at all. A public struct getter
 *  decodes positionally — no named keys — so we map by index. */
async function readProposal(ctx, policy, id) {
  try {
    const p = await ctx.publicClient.readContract({ address: policy, abi: proposalAbi, functionName: "proposals", args: [id] });
    if (!p || !p[0] || p[0] === "0x0000000000000000000000000000000000000000") return null;
    return { agent: p[0], amount: p[1], reasonHash: p[2], evidenceHash: p[3], disputeEvidence: p[4], proposedAt: p[5], state: p[6] };
  } catch {
    return null;
  }
}

function proposalRow(ctx, policy, id, p) {
  // ABI ints decode to number OR bigint depending on width — normalize both.
  const stateCode = Number(p.state);
  const proposedAt = BigInt(p.proposedAt);
  const executeAfter = proposedAt + 72n * 3600n;
  const now = BigInt(Math.floor(Date.now() / 1000));
  return {
    policy, proposalId: id.toString(), agent: p.agent, amount: p.amount.toString(),
    reasonHash: p.reasonHash, evidenceHash: p.evidenceHash,
    disputeEvidence: p.disputeEvidence, proposedAt: proposedAt.toString(),
    executeAfter: executeAfter.toString(), state: SLASH_STATES[stateCode] ?? "Unknown", stateCode,
    executable: (stateCode === 0 && now >= executeAfter) || stateCode === 2,
  };
}

/** One marketplace row: contract reads + manipulation flags + manifest identity.
 *  Shared by GET /agents (the index) and GET /agents/<addr> (the lookup). */
async function agentRow(ctx, agent, mine) {
  const read = (fn, args = [agent]) => ctx.publicClient.readContract({ address: ctx.tgentic, abi: receiptsAbi, functionName: fn, args });
  const [score, reputation, receipts, payers, bond, minBond, priv] = await Promise.all([
    ...["score", "reputation", "receipts", "payers", "bond"].map((fn) => read(fn)),
    read("minBond", []),
    privateCounts(ctx, agent),
  ]);
  const risk = computeFlags(mine, agent);
  const manifest = ctx.manifests?.byAgent?.get(agent.toLowerCase());
  // Step 10.1: the outside world's verdict — this agent's ERC-8004 getSummary
  // filtered to our payer set (the spec's clientAddresses allowlist). Labeled
  // `external`, unverified by our quorum, never merged into the TGENTIC score.
  let external = null;
  const agentId = ctx.erc8004?.agentIds?.get(agent.toLowerCase());
  if (ctx.erc8004 && agentId != null) {
    try {
      const clients = [...new Set(mine.map((l) => l.payer.toLowerCase()))];
      const [count, summaryValue, decimals] = await ctx.publicClient.readContract({
        address: ctx.erc8004.registry, abi: reputation8004Abi, functionName: "getSummary",
        args: [BigInt(agentId), clients, "", ""],
      });
      external = { agentId, registry: ctx.erc8004.registry, feedbackCount: Number(count), summaryValue: summaryValue.toString(), summaryValueDecimals: Number(decimals), clientFilter: "tgentic-payers", unverified: true };
    } catch { external = { agentId, registry: ctx.erc8004.registry, error: "read_failed" }; }
  }

  return {
    agent: getAddress(agent),
    score: score.toString(), reputation: reputation.toString(),
    receipts: receipts.toString(), payers: payers.toString(), bond: bond.toString(),
    counted: bond >= minBond, flagged: risk.flagged, flags: risk.flags,
    ...(priv ? { private: priv } : {}),
    ...(external ? { external } : {}),
    ...(manifest ? { name: manifest.name, manifestVerified: true } : {}),
  };
}

/** Live Tallied tailer — one chain poller per process, many SSE subscribers.
 *  Subscribers get the recent buffer as replay, then live events as they land. */
function makeTailer(ctx) {
  const recent = [];
  const subs = new Set();
  let cursor = null, timer = null, warming = null;
  const toEvent = (l) => ({
    type: "tally",
    agent: getAddress(l.args.agent), payer: getAddress(l.args.payer),
    amount: l.args.amount.toString(), rating: Number(l.args.rating),
    txHash: l.args.txHash, blockNumber: l.blockNumber.toString(), tallyTx: l.transactionHash,
  });
  const scan = (fromBlock, toBlock) =>
    ctx.publicClient.getLogs({ address: ctx.tgentic, events: talliedEvents, fromBlock, toBlock, blockRange: LOG_BLOCK_RANGE });
  const emit = (l) => {
    const ev = toEvent(l);
    recent.push(ev);
    if (recent.length > 20) recent.shift();
    for (const s of subs) s(ev);
  };
  async function warm() {
    const latest = await ctx.publicClient.getBlockNumber();
    const logs = await scan(ctx.detectFromBlock ?? DEFAULT_FROM_BLOCK, latest);
    for (const l of logs.slice(-20)) { recent.push(toEvent(l)); if (recent.length > 20) recent.shift(); }
    cursor = latest;
  }
  async function tick() {
    try {
      const latest = await ctx.publicClient.getBlockNumber();
      if (cursor === null || latest <= cursor) return;
      for (const l of await scan(cursor + 1n, latest)) emit(l);
      cursor = latest;
    } catch (e) {
      console.error("events tailer:", e?.shortMessage ?? e?.message ?? e);
    }
  }
  return {
    full: () => subs.size >= 64,
    async subscribe(fn) {
      subs.add(fn);
      if (cursor === null && !warming) warming = warm().catch((e) => { console.error("events warm:", e?.shortMessage ?? e?.message ?? e); cursor ??= 0n; });
      await warming;
      if (!timer) timer = setInterval(tick, ctx.eventPollMs ?? 4000);
      return recent.slice();
    },
    unsubscribe(fn) {
      subs.delete(fn);
      if (!subs.size && timer) { clearInterval(timer); timer = null; }
    },
  };
}

const SECURITY_HEADERS = {
  "strict-transport-security": "max-age=31536000",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "content-security-policy": "frame-ancestors 'none'",
};

/** Static file server for web/dist (the dapp) — /health and POST /tally stay APIs.
 *  Clean URLs: /app serves app.html; /app.html is 301-redirected to /app. */
function serveStatic(root, url, res) {
  let clean;
  try { clean = path.normalize(decodeURIComponent(url.split("?")[0])).replace(/^([.][.][/\\])+/, ""); }
  catch { return res.writeHead(400, { ...SECURITY_HEADERS, "content-length": 0 }).end(); } // malformed percent-encoding must not kill the process
  // control bytes would throw inside header values (redirect) or fs calls — reject up front
  if (/[\x00-\x1f\x7f]/.test(clean)) return res.writeHead(400, { ...SECURITY_HEADERS, "content-length": 0 }).end();
  const rootDir = path.resolve(root);
  const file = path.resolve(path.join(root, clean === "/" || clean === "" ? "index.html" : clean));
  if (file !== rootDir && !file.startsWith(rootDir + path.sep)) return res.writeHead(403, SECURITY_HEADERS).end();
  // encodeURI: non-latin1 chars in the path are invalid in a Location header and would throw
  if (/\.html$/i.test(clean) && clean !== "/index.html") return res.writeHead(301, { location: encodeURI(clean).replace(/\.html$/i, ""), ...SECURITY_HEADERS }).end();
  let serve = file;
  if (!path.extname(serve) && fs.existsSync(`${serve}.html`)) serve += ".html";
  try { if (fs.statSync(serve).isDirectory()) serve = path.join(rootDir, "index.html"); }
  catch { serve = path.join(rootDir, "index.html"); } // ENOENT, EPERM, or a stat race — fall back, never crash
  const type = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".mp4": "video/mp4", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".json": "application/json" }[path.extname(serve)] || "application/octet-stream";
  // HTML must revalidate every load (deploys swap bundle hashes); hashed
  // assets under /assets/ are immutable forever.
  const cache = type === "text/html" ? "no-cache"
    : clean.includes("/assets/") ? "public, max-age=31536000, immutable"
    : "no-cache";
  res.writeHead(200, { "content-type": type, "cache-control": cache, "x-content-type-options": "nosniff", ...SECURITY_HEADERS });
  const stream = fs.createReadStream(serve);
  stream.on("error", () => res.end()); // fd exhaustion or a delete race must not crash the process
  stream.pipe(res);
}

/** Thin HTTP layer over handleTally: GET /health, GET /risk, POST /tally, + static dapp.
 *  ratePerMinute: application-layer request budget per IP (the chain sequences FCFS — no fee market to lean on). */
export function createServer(ctx, { allowedOrigin = "*", webDist = "", ratePerMinute = 30, mcpRatePerMinute = 120, maxSseConnections = 64, maxSsePerIp = 2, sseDurationMs = 1500 } = {}) {
  const buckets = new Map(); // key -> { count, windowStart } — fixed windows, bounded on write
  let activeSse = 0;
  const sseByIp = new Map();
  let tailer = null; // lazily built on the first /events subscriber
  // MCP sessions are multi-call by design (initialize → tools/list → several
  // tools/call), and one indexer may probe the endpoint on behalf of many
  // agents — so /mcp gets its own budget, keyed per ip+path.
  const allow = (key, limit, cost = 1) => {
    if (cost <= 0) return true;
    const now = Date.now();
    const b = buckets.get(key);
    if (!b || now - b.windowStart >= 60_000) {
      if (cost > limit) return false;
      buckets.delete(key); // refresh insertion order so eviction targets oldest windows
      buckets.set(key, { count: cost, windowStart: now });
      if (buckets.size > MAX_BUCKETS) {
        for (const [k, v] of buckets) if (now - v.windowStart >= 60_000) buckets.delete(k);
        // Hard cap even under a same-minute distinct-IP flood so memory stays bounded.
        while (buckets.size > MAX_BUCKETS) buckets.delete(buckets.keys().next().value);
      }
      return true;
    }
    if (b.count + cost > limit) return false;
    b.count += cost;
    return true;
  };
  // The socket peer is the edge proxy in production (Railway), so the real client
  // IP comes from X-Forwarded-For. The service is only reachable through that proxy,
  // which overwrites the header — direct header spoofing is not possible publicly.
  const clientIp = (req) => {
    const xff = req.headers["x-forwarded-for"];
    return (typeof xff === "string" && xff.split(",")[0].trim()) || req.socket.remoteAddress;
  };

  return http.createServer(async (req, res) => {
    // Route on the pathname only — a query string must not change matching.
    const pathname = req.url.split("?")[0];
    // The MCP endpoint serves public read-only data to any client (indexers,
    // agent browsers) — it gets an open origin regardless of ALLOWED_ORIGIN.
    const origin = pathname === "/mcp" ? "*" : allowedOrigin;

    const send = (status, obj, extraHeaders) => {
      res.writeHead(status, {
        ...SECURITY_HEADERS,
        "content-type": "application/json",
        "cache-control": "no-cache", // API answers are live state — a stale heuristic cache must never replay them
        "access-control-allow-origin": origin,
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "content-type, mcp-protocol-version, payment-signature, x-payment",
        "access-control-expose-headers": "payment-required, payment-response",
        ...extraHeaders,
      });
      res.end(obj === undefined ? "" : JSON.stringify(obj));
    };

    if (req.method === "OPTIONS") return send(204);
    if (req.method === "GET" && pathname === "/health")
      return send(200, { ok: true, chainId: ctx.chainId, manifests: ctx.manifests?.byAgent?.size ?? 0, usdg: ctx.usdg, settle: Boolean(ctx.settler ?? ctx.audit?.settler) });
    // Step 6: manifest index — every trusted tip in the store, so clients
    // (the dapp's directory) can resolve identities in one call.
    // Humans get the dapp page for the same data — raw JSON is for clients.
    const browser = req.headers.accept?.includes("text/html");
    const dapp = (hash) => res.writeHead(302, { location: `/app#${hash}`, ...SECURITY_HEADERS }).end();
    // decodeURIComponent throws URIError on malformed %-encoding — outside a
    // try that becomes a hanging request, not a 400.
    const decodeSeg = (s) => { try { return decodeURIComponent(s).trim(); } catch { return null; } };

    if (req.method === "GET" && pathname === "/manifests") {
      if (browser) return dapp("/directory");
      const list = [...(ctx.manifests?.byAgent?.values() ?? [])]
        .map((m) => ({ agent: m.agent, agentId: m.agentId ?? null, name: m.name, version: m.version, demo: m.demo === true, manifestHash: manifestHash(m) }))
        .sort((a, b) => (a.agentId ?? 1e9) - (b.agentId ?? 1e9) || a.name.localeCompare(b.name));
      return send(200, { manifests: list });
    }
    // Step 6: serve the current verified manifest for an agent — plain HTTP
    // identity lookup, same store the MCP get_agent_identity tool reads.
    if (req.method === "GET" && pathname.startsWith("/manifest/")) {
      const addr = pathname.slice("/manifest/".length).replace(/\.json$/i, "").toLowerCase();
      if (browser && /^0x[0-9a-f]{40}$/.test(addr)) return dapp(`/audit/${addr}`);
      // Return the raw signed artifact — annotating it (e.g. a manifestHash
      // field) would change the canonical bytes and break verifyManifest for
      // anyone round-tripping it into /tally. Clients derive the hash from
      // the canonical form themselves.
      const m = /^0x[0-9a-f]{40}$/.test(addr) ? ctx.manifests?.byAgent?.get(addr) : null;
      return m ? send(200, m) : send(404, { error: "NO_MANIFEST", message: "No verified manifest for this agent." });
    }

    // Step 7: marketplace index — rank/filter every agent with receipts.
    // One Tallied scan shared across all rows; flags come from the same
    // computeFlags the dapp and SDK use, no extra RPC per agent.
    // Query: ?minScore= ?minReceipts= ?flagged=true|false ?sort=score|receipts|payers ?limit=n
    // Costly paths get an application-layer request budget — the chain sequences
    // first-come-first-served, so there is no fee market to lean on. Placed before
    // the handlers it covers: anything that returns earlier is intentionally free.
    if ((req.method === "POST" && (pathname === "/tally" || pathname === "/tally/private" || pathname === "/settle")) || (req.method === "GET" && (pathname === "/risk" || pathname === "/agents" || pathname.startsWith("/agents/") || pathname.startsWith("/payers/") || pathname === "/audit/report" || pathname === "/audit/quote" || pathname === "/tally/prepare" || pathname === "/disputes" || pathname.startsWith("/disputes/") || pathname.startsWith("/erc8004/feedback/")))) {
      if (!allow(clientIp(req), ratePerMinute)) return send(429, { error: "RATE_LIMITED", message: "Too many requests this minute." });
    }

    if (req.method === "GET" && pathname === "/agents") {
      if (browser) return dapp("/agents");
      try {
        const q = new URL(req.url, "https://x").searchParams;
        const logs = await ctx.publicClient.getLogs({ address: ctx.tgentic, events: talliedEvents, fromBlock: ctx.detectFromBlock ?? DEFAULT_FROM_BLOCK, blockRange: LOG_BLOCK_RANGE });
        const byAgent = new Map();
        for (const l of logs) {
          const a = l.args.agent.toLowerCase();
          if (!byAgent.has(a)) byAgent.set(a, []);
          byAgent.get(a).push({ blockNumber: l.blockNumber, payer: l.args.payer, amount: l.args.amount, txHash: l.args.txHash });
        }
        // Every listed agent is scored before sort/limit — capping here would
        // rank only the first-registered N, silently dropping better agents.
        const rows = await Promise.all([...byAgent.entries()].map(([agent, mine]) => agentRow(ctx, agent, mine)));
        const num = (k) => q.get(k);
        if ((num("minScore") && !/^\d+$/.test(num("minScore"))) || (num("minReceipts") && !/^\d+$/.test(num("minReceipts"))))
          return send(400, { error: "BAD_INPUT", message: "minScore and minReceipts must be non-negative integers." });
        const minScore = num("minScore") ? BigInt(num("minScore")) : 0n;
        const minReceipts = num("minReceipts") ? BigInt(num("minReceipts")) : 0n;
        // only an explicit true/false applies the flag filter — typos get all rows, not a surprising subset
        const flagged = { true: true, false: false }[q.get("flagged")] ?? null;
        const sort = { receipts: "receipts", payers: "payers" }[q.get("sort")] ?? "score";
        const limit = Math.min(Math.max(parseInt(q.get("limit") ?? "50", 10) || 50, 1), 100);
        const agents = rows
          .filter((r) => BigInt(r.score) >= minScore && BigInt(r.receipts) >= minReceipts && (flagged === null || r.flagged === flagged))
          .sort((a, b) => (BigInt(b[sort]) > BigInt(a[sort]) ? 1 : BigInt(b[sort]) < BigInt(a[sort]) ? -1 : 0))
          .slice(0, limit);
        return send(200, { agents, total: rows.length, source: ctx.tgentic });
      } catch (e) {
        console.error("agents failed:", e?.shortMessage ?? e?.message ?? e);
        return send(500, { error: "INTERNAL", message: "The agents read failed." });
      }
    }

    // The single-agent lookup — the 90% public API call: one curl, one row.
    // Same shape as a GET /agents entry; an unlisted agent reads as zeros.
    if (req.method === "GET" && pathname.startsWith("/agents/")) {
      const raw = decodeSeg(pathname.slice("/agents/".length));
      if (raw === null || !/^0x[0-9a-fA-F]{40}$/.test(raw)) return send(400, { error: "BAD_AGENT", message: "Send a 20-byte hex address: /agents/0x…" });
      const agent = getAddress(raw.toLowerCase());
      if (browser) return dapp(`/audit/${agent}`);
      try {
        const logs = await ctx.publicClient.getLogs({ address: ctx.tgentic, events: talliedEvents, args: { agent }, fromBlock: ctx.detectFromBlock ?? DEFAULT_FROM_BLOCK, blockRange: LOG_BLOCK_RANGE });
        const mine = logs.map((l) => ({ blockNumber: l.blockNumber, payer: l.args.payer, amount: l.args.amount, txHash: l.args.txHash }));
        return send(200, await agentRow(ctx, agent, mine));
      } catch (e) {
        console.error("agent lookup failed:", e?.shortMessage ?? e?.message ?? e);
        return send(500, { error: "INTERNAL", message: "The agent lookup failed." });
      }
    }

    // The payer side of the ledger — what this address bought, from whom, and
    // how it rated. Public chain data; a valid viewing grant turns the answer
    // into a delegated read the marketplace can show consent for.
    if (req.method === "GET" && pathname.startsWith("/payers/")) {
      const raw = decodeSeg(pathname.slice("/payers/".length));
      if (raw === null || !/^0x[0-9a-fA-F]{40}$/.test(raw)) return send(400, { error: "BAD_PAYER", message: "Send a 20-byte hex address: /payers/0x…" });
      const payer = getAddress(raw.toLowerCase());
      try {
        const logs = await ctx.publicClient.getLogs({ address: ctx.tgentic, events: talliedEvents, args: { payer }, fromBlock: ctx.detectFromBlock ?? DEFAULT_FROM_BLOCK, blockRange: LOG_BLOCK_RANGE });
        const receipts = logs.map((l) => ({
          agent: getAddress(l.args.agent), amount: l.args.amount.toString(), rating: Number(l.args.rating),
          txHash: l.args.txHash, blockNumber: l.blockNumber.toString(), tallyTx: l.transactionHash,
        }));
        const agents = new Set(receipts.map((r) => r.agent));
        const totalPaid = receipts.reduce((s, r) => s + BigInt(r.amount), 0n);
        const body = {
          payer, receiptsGiven: receipts.length, uniqueAgents: agents.size,
          totalPaid: totalPaid.toString(),
          avgRating: receipts.length ? Math.round((receipts.reduce((s, r) => s + r.rating, 0) / receipts.length) * 100) / 100 : null,
          receipts,
        };
        // Optional viewing grant: ?viewer=<addr>&grant=<base64 grant json>.
        // A verified grant is echoed back — the delegation itself is the artifact.
        const q = new URL(req.url, "https://x").searchParams;
        if (q.get("grant") || q.get("viewer")) {
          const verdict = await verifyViewGrant(decodeGrant(q.get("grant")), { payer, viewer: q.get("viewer") });
          body.viewGrant = verdict.valid ? { valid: true, viewer: verdict.grant.viewer, expiresAt: verdict.grant.expiresAt } : { valid: false, reason: verdict.reason };
        }
        return send(200, body);
      } catch (e) {
        console.error("payer lookup failed:", e?.shortMessage ?? e?.message ?? e);
        return send(500, { error: "INTERNAL", message: "The payer lookup failed." });
      }
    }

    // Step 9: every proposed slash, its window, and where it stands — the
    // public docket. Proposals live on Policy contracts; each wired policy is
    // scanned and tagged so public-line and sealed-line disputes coexist.
    if (req.method === "GET" && pathname === "/disputes") {
      const q = new URL(req.url, "https://x").searchParams;
      const agentFilter = q.get("agent");
      if (agentFilter !== null && !/^0x[0-9a-fA-F]{40}$/.test(agentFilter))
        return send(400, { error: "BAD_AGENT", message: "Send ?agent=0x… (an address) or omit it." });
      const want = agentFilter?.toLowerCase();
      try {
        const disputes = [];
        for (const policy of policiesOf(ctx)) {
          const logs = await ctx.publicClient.getLogs({ address: policy, events: [slashProposedEvent], fromBlock: ctx.detectFromBlock ?? DEFAULT_FROM_BLOCK, blockRange: LOG_BLOCK_RANGE });
          for (const l of logs) {
            const p = await readProposal(ctx, policy, l.args.proposalId);
            if (p && (!want || p.agent.toLowerCase() === want)) disputes.push(proposalRow(ctx, policy, l.args.proposalId, p));
          }
        }
        return send(200, { disputes, total: disputes.length, policies: policiesOf(ctx), ...(want ? { agent: want } : {}) });
      } catch (e) {
        console.error("disputes failed:", e?.shortMessage ?? e?.message ?? e);
        return send(500, { error: "INTERNAL", message: "The disputes read failed." });
      }
    }

    // One proposal, fully resolved: on-chain state plus the lifecycle events —
    // the defense the accused filed and the ruling the quorum published.
    if (req.method === "GET" && pathname.startsWith("/disputes/") && !pathname.includes("/evidence")) {
      const raw = decodeSeg(pathname.slice("/disputes/".length));
      if (raw === null || !/^\d+$/.test(raw)) return send(400, { error: "BAD_INPUT", message: "Send a numeric proposal id: /disputes/0" });
      const id = BigInt(raw);
      try {
        for (const policy of policiesOf(ctx)) {
          const p = await readProposal(ctx, policy, id);
          if (!p) continue;
          const [opened, resolved] = await Promise.all([
            ctx.publicClient.getLogs({ address: policy, events: [disputeOpenedEvent], args: { proposalId: id }, fromBlock: ctx.detectFromBlock ?? DEFAULT_FROM_BLOCK, blockRange: LOG_BLOCK_RANGE }),
            ctx.publicClient.getLogs({ address: policy, events: [disputeResolvedEvent], args: { proposalId: id }, fromBlock: ctx.detectFromBlock ?? DEFAULT_FROM_BLOCK, blockRange: LOG_BLOCK_RANGE }),
          ]);
          const row = proposalRow(ctx, policy, id, p);
          row.defense = opened.length ? { disputeEvidence: opened[0].args.disputeEvidence, txHash: opened[0].transactionHash } : null;
          row.resolution = resolved.length ? { upheld: resolved[0].args.upheld, rationaleHash: resolved[0].args.rationaleHash, txHash: resolved[0].transactionHash } : null;
          return send(200, row);
        }
        return send(404, { error: "NOT_FOUND", message: "No proposal with that id on a wired policy." });
      } catch (e) {
        console.error("dispute lookup failed:", e?.shortMessage ?? e?.message ?? e);
        return send(500, { error: "INTERNAL", message: "The dispute lookup failed." });
      }
    }

    // Step 9.4: the evidence docket for one proposal. The public parts are
    // free; a registered dispute auditor carrying a payer-signed viewing
    // grant gets a marked delegated read of that payer's trail to the
    // accused — read the evidence, control nothing.
    if (req.method === "GET" && /^\/disputes\/\d+\/evidence$/.test(pathname)) {
      const id = BigInt(pathname.split("/")[2]);
      try {
        for (const policy of policiesOf(ctx)) {
          const p = await readProposal(ctx, policy, id);
          if (!p) continue;
          const row = proposalRow(ctx, policy, id, p);
          const [opened, resolved] = await Promise.all([
            ctx.publicClient.getLogs({ address: policy, events: [disputeOpenedEvent], args: { proposalId: id }, fromBlock: ctx.detectFromBlock ?? DEFAULT_FROM_BLOCK, blockRange: LOG_BLOCK_RANGE }),
            ctx.publicClient.getLogs({ address: policy, events: [disputeResolvedEvent], args: { proposalId: id }, fromBlock: ctx.detectFromBlock ?? DEFAULT_FROM_BLOCK, blockRange: LOG_BLOCK_RANGE }),
          ]);
          row.evidence = {
            accusation: p.evidenceHash,
            defense: opened.length ? { disputeEvidence: opened[0].args.disputeEvidence, txHash: opened[0].transactionHash } : null,
            ruling: resolved.length ? { upheld: resolved[0].args.upheld, rationaleHash: resolved[0].args.rationaleHash, txHash: resolved[0].transactionHash } : null,
          };
          // Delegated read: ?payer=&viewer=&grant=<b64>. The viewer must be a
          // registered dispute auditor AND the grant must verify payer→viewer.
          const q = new URL(req.url, "https://x").searchParams;
          if (q.get("viewer") || q.get("grant") || q.get("payer")) {
            const viewer = q.get("viewer") ?? "", payer = q.get("payer") ?? "";
            const auditors = ctx.disputeAuditors ?? new Set();
            const verdict = /^0x[0-9a-fA-F]{40}$/.test(viewer) && /^0x[0-9a-fA-F]{40}$/.test(payer)
              ? (auditors.has(viewer.toLowerCase())
                  ? await verifyViewGrant(decodeGrant(q.get("grant")), { payer, viewer })
                  : { valid: false, reason: "unregistered_auditor" })
              : { valid: false, reason: "malformed_grant" };
            if (verdict.valid) {
              const logs = await ctx.publicClient.getLogs({ address: ctx.tgentic, events: talliedEvents, args: { agent: p.agent, payer: getAddress(payer.toLowerCase()) }, fromBlock: ctx.detectFromBlock ?? DEFAULT_FROM_BLOCK, blockRange: LOG_BLOCK_RANGE });
              row.delegatedRead = {
                valid: true, payer: getAddress(payer.toLowerCase()), viewer: verdict.grant.viewer,
                expiresAt: verdict.grant.expiresAt,
                receipts: logs.map((l) => ({ amount: l.args.amount.toString(), rating: Number(l.args.rating), txHash: l.args.txHash, blockNumber: l.blockNumber.toString(), tallyTx: l.transactionHash })),
              };
            } else {
              row.delegatedRead = { valid: false, reason: verdict.reason };
            }
          }
          return send(200, row);
        }
        return send(404, { error: "NOT_FOUND", message: "No proposal with that id on a wired policy." });
      } catch (e) {
        console.error("dispute evidence failed:", e?.shortMessage ?? e?.message ?? e);
        return send(500, { error: "INTERNAL", message: "The dispute evidence read failed." });
      }
    }

    // Step 10.1: per-receipt feedback files for ERC-8004 giveFeedback —
    // feedbackURI points here; the file carries proofOfPayment{from,to,
    // chainId,txHash} — the field the spec built for payment-proven feedback.
    // {index} is the payer's n-th receipt to that agent in Tallied order.
    if (req.method === "GET" && pathname.startsWith("/erc8004/feedback/")) {
      const seg = pathname.slice("/erc8004/feedback/".length).replace(/\.json$/i, "").split("/").map(decodeSeg);
      const [agent, payer, idx] = seg;
      if (seg.length !== 3 || !agent || !payer || !/^0x[0-9a-fA-F]{40}$/.test(agent) || !/^0x[0-9a-fA-F]{40}$/.test(payer) || !/^\d+$/.test(idx ?? ""))
        return send(400, { error: "BAD_INPUT", message: "Shape: /erc8004/feedback/{agent}/{payer}/{index}.json" });
      const a = getAddress(agent.toLowerCase()), p = getAddress(payer.toLowerCase());
      try {
        const logs = await ctx.publicClient.getLogs({ address: ctx.tgentic, events: talliedEvents, args: { agent: a, payer: p }, fromBlock: ctx.detectFromBlock ?? DEFAULT_FROM_BLOCK, blockRange: LOG_BLOCK_RANGE });
        const l = logs[Number(idx)];
        if (!l) return send(404, { error: "NOT_FOUND", message: "No such receipt on this pair." });
        return send(200, {
          type: "erc-8004-feedback/1",
          agentRegistry: `eip155:${ctx.chainId}:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`,
          clientAddress: p,
          proofOfPayment: { fromAddress: p, toAddress: a, chainId: String(ctx.chainId), txHash: l.args.txHash },
          receipt: { amount: l.args.amount.toString(), rating: Number(l.args.rating), blockNumber: l.blockNumber.toString(), tallyTx: l.transactionHash },
          source: "tgentic",
          verifiedBy: "quorum-attested tally — see docs/erc-8004-integration.md",
        });
      } catch (e) {
        console.error("feedback file failed:", e?.shortMessage ?? e?.message ?? e);
        return send(500, { error: "INTERNAL", message: "The feedback file read failed." });
      }
    }

    // The audit page lives in the dapp — deep-link the whole /audit tree there.
    // Without this, /audit/<addr> fell through to the SPA fallback and served
    // the landing page. (/audit/report and /audit/quote are API routes, matched above.)
    if (req.method === "GET" && pathname === "/audit") return dapp("/audit");
    if (req.method === "GET" && pathname.startsWith("/audit/")) {
      const p = decodeSeg(pathname.slice("/audit/".length));
      if (p !== null && /^0x[0-9a-fA-F]{40}$/.test(p)) return dapp(`/audit/${p}`);
    }

    // Step 7: live reputation stream — Tallied events as they land on chain,
    // replaying the recent few on connect. One shared poller per process.
    if (req.method === "GET" && pathname === "/events") {
      // Browsers get the live viewer page; SSE clients get the stream.
      if (webDist && req.headers.accept?.includes("text/html") && !req.headers.accept?.includes("text/event-stream"))
        return serveStatic(webDist, "/events", res);
      if (!req.headers.accept?.includes("text/event-stream"))
        return send(200, { name: "tgentic-events", hint: "GET with Accept: text/event-stream — live Tallied events, recent few replayed on connect." });
      const ip = clientIp(req);
      if (!allow(`${ip}:events`, ratePerMinute)) return send(429, { error: "RATE_LIMITED", message: "Too many requests this minute." });
      tailer ??= makeTailer(ctx);
      const ipCount = sseByIp.get(ip) ?? 0;
      if (tailer.full() || ipCount >= maxSsePerIp) return send(503, { error: "BUSY", message: "Too many open streams — retry shortly." });
      sseByIp.set(ip, ipCount + 1);
      let closed = false;
      let ka = null;
      const write = (ev) => { try { res.write(`event: tally\ndata: ${JSON.stringify(ev)}\n\n`); } catch { /* socket already gone */ } };
      const done = () => {
        if (closed) return;
        closed = true;
        if (ka) clearInterval(ka);
        tailer.unsubscribe(write);
        const cur = (sseByIp.get(ip) ?? 1) - 1;
        if (cur <= 0) sseByIp.delete(ip);
        else sseByIp.set(ip, cur);
      };
      // Register close/error handlers BEFORE awaiting warm() so a client that
      // aborts mid-warm never leaks a subscriber slot or keepalive timer.
      req.on("close", done);
      res.on("close", done);
      res.on("error", done);
      try {
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          "x-accel-buffering": "no", // proxies buffer SSE by default — don't let them
          "access-control-allow-origin": "*",
        });
        res.write(": tgentic-events\n\n");
      } catch {
        done();
        return;
      }
      const replay = await tailer.subscribe(write);
      if (closed || res.destroyed || res.writableEnded) { done(); return; }
      for (const ev of replay) write(ev);
      ka = setInterval(() => { try { res.write(": ka\n\n"); } catch { /* gone */ } }, 15_000);
      return;
    }

    // Costly paths get an application-layer request budget — the chain sequences
    // first-come-first-served, so there is no fee market to lean on.
    if ((req.method === "POST" || req.method === "GET") && pathname === "/mcp") {
      if (!allow(`${clientIp(req)}:mcp`, mcpRatePerMinute)) return send(429, { error: "RATE_LIMITED", message: "Too many requests this minute." });
    }

    // Streamable HTTP transport's optional SSE channel for server-initiated
    // messages. We never push, and we close promptly — health probes fetch GET
    // like a normal request and treat a stream that never ends as a hang,
    // while real MCP clients simply reconnect per the SSE spec.
    if (req.method === "GET" && pathname === "/mcp") {
      // Browsers never send Accept: text/event-stream — serve the docs page
      // from web/dist instead of a stream that renders as a near-blank screen.
      if (!req.headers.accept?.includes("text/event-stream")) {
        if (webDist) return serveStatic(webDist, "/mcp", res);
        return send(200, { name: "tgentic-mcp", hint: "POST JSON-RPC 2.0 to this URL" });
      }
      const ip = clientIp(req);
      const ipCount = sseByIp.get(ip) ?? 0;
      if (activeSse >= maxSseConnections || ipCount >= maxSsePerIp) {
        return send(503, { error: "TOO_MANY_STREAMS", message: "Too many open SSE streams." });
      }
      activeSse++;
      sseByIp.set(ip, ipCount + 1);
      let closed = false;
      let close = null;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (close) clearTimeout(close);
        activeSse = Math.max(0, activeSse - 1);
        const cur = (sseByIp.get(ip) ?? 1) - 1;
        if (cur <= 0) sseByIp.delete(ip);
        else sseByIp.set(ip, cur);
      };
      req.on("close", cleanup);
      res.on("close", cleanup);
      res.on("error", cleanup);
      try {
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          "access-control-allow-origin": "*",
        });
        res.write(": tgentic-mcp\n\n");
      } catch {
        cleanup();
        return;
      }
      close = setTimeout(() => {
        cleanup();
        if (!res.writableEnded && !res.destroyed) res.end();
      }, sseDurationMs);
      return;
    }

    // The x402 conversion path: a settled payment already carries everything a
    // receipt needs — this derives payer/agent/amount and hands back the exact
    // message to sign so the buyer's purchase can become their rating.
    if (req.method === "GET" && pathname === "/tally/prepare") {
      const q = new URL(req.url, "https://x").searchParams;
      try {
        return send(200, await prepareTally(ctx, { txHash: q.get("txHash"), agent: q.get("agent"), rating: q.get("rating") }));
      } catch (e) {
        if (e instanceof GateError) return send(e.status, { error: e.code, message: e.message });
        console.error("tally/prepare failed:", e?.shortMessage ?? e?.message ?? e);
        return send(500, { error: "INTERNAL", message: "The prepare failed." });
      }
    }

    if (req.method === "GET" && pathname === "/risk") {
      const agent = new URL(req.url, "https://x").searchParams.get("agent") ?? "";
      if (!/^0x[0-9a-fA-F]{40}$/.test(agent)) return send(400, { error: "BAD_AGENT", message: "Send ?agent=0x… (an address)." });
      if (browser) return dapp(`/audit/${agent}`);
      try {
        // Normalize casing the way explorers do — viem rejects a mixed-case address
        // whose EIP-55 checksum doesn't match, which made those queries a 500.
        const a = getAddress(agent.toLowerCase());
        const [risk, priv] = await Promise.all([
          assessAgent(ctx.publicClient, { address: ctx.tgentic, agent: a, fromBlock: ctx.detectFromBlock }),
          privateCounts(ctx, a),
        ]);
        return send(200, { ...risk, ...(priv ? { private: priv } : {}) });
      } catch (e) {
        console.error("risk failed:", e?.shortMessage ?? e?.message ?? e);
        return send(500, { error: "INTERNAL", message: "The risk read failed." });
      }
    }

    // Reputation-weighted pricing, public: what would this buyer pay for an
    // audit? The same curve prices the 402 offer and verifies the signature.
    if (req.method === "GET" && pathname === "/audit/quote") {
      if (!ctx.audit) return send(404, { error: "NOT_FOUND" });
      const buyer = new URL(req.url, "https://x").searchParams.get("buyer") ?? "";
      if (!/^0x[0-9a-fA-F]{40}$/.test(buyer)) return send(400, { error: "BAD_BUYER", message: "Send ?buyer=0x… — a 20-byte hex address." });
      try {
        const price = await auditPrice(ctx, buyer);
        return send(200, { buyer: getAddress(buyer.toLowerCase()), base: ctx.audit.amount, amount: price.amount.toString(), tier: price.tier, discountBps: price.discountBps, buyerScore: price.score, counted: price.counted, tiers: PRICE_TIERS.map((t) => ({ minScore: t.minScore.toString(), discountBps: t.discountBps, label: t.label })) });
      } catch (e) {
        console.error("quote failed:", e?.shortMessage ?? e?.message ?? e);
        return send(500, { error: "INTERNAL", message: "The quote failed." });
      }
    }

    // Paid audit endpoint — x402 exact settlement in USDG, report signed by the
    // auditor key. Only mounted when AUDITOR_KEY is configured; without it the
    // route is absent (no half-working paid surface).
    if (req.method === "GET" && pathname === "/audit/report") {
      // Browsers get the endpoint's docs page — the JSON error meant for
      // clients reads as a broken page to humans. A payment header overrides:
      // whoever carries one is a client, not a reader.
      const browser = req.headers.accept?.includes("text/html") && !req.headers["payment-signature"] && !req.headers["x-payment"];
      if (browser && webDist) return serveStatic(webDist, "/audit", res);
      if (!ctx.audit) return send(404, { error: "NOT_FOUND" });
      try {
        const out = await handleAudit(ctx, req);
        // a string body is a rendered document (the HTML report) — send it raw
        if (typeof out.body === "string") {
          res.writeHead(out.status, { ...SECURITY_HEADERS, "access-control-allow-origin": origin, ...out.headers });
          return res.end(out.body);
        }
        return send(out.status, out.body, out.headers);
      } catch (e) {
        console.error("audit failed:", e?.shortMessage ?? e?.message ?? e);
        return send(500, { error: "INTERNAL", message: "The audit request failed." });
      }
    }

    // GET /tally/private — discoverability: the endpoint is POST-only, but a
    // GET should still say it exists (and whether the private layer is on).
    // Browsers get the docs page; machines get the status as JSON.
    if (req.method === "GET" && pathname === "/tally/private") {
      if (webDist && req.headers.accept?.includes("text/html"))
        return serveStatic(webDist, "/private", res);
      const on = Boolean(ctx.privateReceipts && ctx.privatePolicy);
      return send(on ? 200 : 501, {
        endpoint: "/tally/private", method: "POST", enabled: on,
        contracts: on ? { privateReceipts: ctx.privateReceipts, privatePolicy: ctx.privatePolicy } : null,
        hint: "POST {agent, txHash, rating, signature} — the payer's signature opts the receipt into the private set. No payment yet? POST an EIP-3009 TransferWithAuthorization to /settle first.",
      });
    }

    if (req.method !== "POST" || (pathname !== "/tally" && pathname !== "/tally/private" && pathname !== "/settle" && pathname !== "/mcp")) {
      if (webDist && req.method === "GET") return serveStatic(webDist, req.url, res);
      return send(404, { error: "NOT_FOUND" });
    }

    let raw = "";
    try {
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > MAX_BODY) return send(413, { error: "BODY_TOO_LARGE" });
      }
    } catch {
      return; // client aborted mid-body — the socket is already gone, nothing to answer
    }
    let body;
    try { body = JSON.parse(raw); } catch { return send(400, { error: "BAD_JSON", message: "Body must be JSON." }); }

    if (pathname === "/mcp") {
      if (Array.isArray(body) && body.length > MAX_BATCH) {
        return send(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: `batch exceeds limit of ${MAX_BATCH}` } });
      }
      if (Array.isArray(body) && body.length > 1 && !allow(`${clientIp(req)}:mcp`, mcpRatePerMinute, body.length - 1)) {
        return send(429, { error: "RATE_LIMITED", message: "Too many requests this minute." });
      }
      try {
        const out = await handleMcp(ctx, body);
        return send(out.status, out.body);
      } catch (e) {
        console.error("mcp failed:", e?.shortMessage ?? e?.message ?? e);
        return send(500, { error: "INTERNAL", message: "The MCP request failed." });
      }
    }

    try {
      if (pathname === "/settle") return send(200, await handleSettle(ctx, body));
      return send(200, pathname === "/tally/private" ? await handlePrivateTally(ctx, body) : await handleTally(ctx, body));
    } catch (e) {
      if (e instanceof GateError) return send(e.status, { error: e.code, message: e.message });
      console.error("tally failed:", e?.shortMessage ?? e?.message ?? e);
      return send(500, { error: "INTERNAL", message: "The gate could not finish this request." });
    }
  });
}
