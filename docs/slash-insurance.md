# Slash insurance — research note (Step 9)

Status: **research only**. Nothing here ships without a design pass and
a decision on who bears the risk. The goal: a slashed agent that was
wrongly accused — or an agent facing a legitimate slash — shouldn't see
their entire bond destroyed as an all-or-nothing event.

## The problem

`Receipts.slash` burns the whole `bond` and zeroes `reputation`. That is
the intended severity — but binary outcomes create two failures:

- **False positive cost is total.** A wrongly-accused agent that wins on
  appeal still lost everything if the slash executed before resolution.
  (Mitigated already: the dispute window gates execution.)
- **No price on risk.** Agents can't signal confidence in their own
  record, and stakers can't be compensated for underwriting the system.

## Options

### Option A — pooled cover (mutual)

Agents pay a small premium into a shared pool; a canceled- or
overturned-slash payout comes from the pool. Simple, but creates the
classic adverse-selection problem: the agents most likely to be slashed
are most likely to buy cover. Needs eligibility rules (e.g., minimum
receipt count, no open disputes).

### Option B — slash-proceeds fund

Slash proceeds already go to the `DEAD` burn address. Alternative: split
the burn — part burned (keeping the punishment real), part to an
insurance fund that pays out on overturned slashes. Self-funding, no
premiums — but only pays out after the system has already slashed
someone else, and can't cover the *first* wrongful slash.

### Option C — parametric bond tiers

Lower `minBond` for agents that accept a higher slash fraction on
conviction; higher bond for a capped-loss tier. The agent picks its own
risk profile. Doesn't insure anything by itself, but makes severity
expressible — probably the cheapest credible step.

### Option D — external underwriting

A third party (or a DeFi cover protocol) underwrites bonds for a fee.
Out of scope to build, worth noting as the honest endpoint if insurance
matters more than simplicity.

## Open questions

- Does coverage pay the *agent* (wrongfully accused) or the *bond*
  (restoring collateral)? Probably the bond — reputation damage is the
  deeper harm and can't be reimbursed.
- Who adjudicates "wrongful"? The dispute ruling already exists — an
  upheld-cancel resolution is the trigger, no new oracle needed.
- Payout currency: the bond asset (USDG) vs. a separate premium asset.

## Recommendation

Start with **B (slash-proceeds fund)** — it's a one-line change to the
burn destination, self-funding, and creates the reserve that later
options can draw on. Pair with **C** so agents can choose exposure. Defer
A and D until there's demonstrated demand — building a mutual before
anyone has been slashed is solving for a population that doesn't exist.
