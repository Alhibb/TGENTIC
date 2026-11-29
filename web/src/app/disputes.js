// Disputes docket — same-origin read of the gate's public /disputes feed
// (Step 9). Proposals live on Policy contracts; the gate scans every wired
// policy and returns the docket rows. Missing endpoint or 404 → empty,
// never a crash — an empty docket is itself the information.

export async function fetchDisputes(agent) {
  try {
    const r = await fetch(`/disputes${agent ? `?agent=${agent}` : ""}`);
    if (!r.ok) return { disputes: [], total: 0, policies: [] };
    const d = await r.json();
    return { disputes: Array.isArray(d.disputes) ? d.disputes : [], total: d.total ?? 0, policies: d.policies ?? [] };
  } catch {
    return { disputes: [], total: 0, policies: [] };
  }
}
