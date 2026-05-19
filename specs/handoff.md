# Handoff — opensalestax-vendure

> **Read first if you're a fresh agent.** Constitution + current-state +
> this file are the canonical bring-up sequence.

## You are here — 2026-05-19 (v1.4.0 shipped — CP-9 first-class shipping)

The Vendure plugin **v1.4.0 is shipped to GitHub + NPM**:
- GitHub: <https://github.com/ejosterberg/opensalestax-vendure/releases/tag/v1.4.0>
- NPM: <https://www.npmjs.com/package/@ejosterberg/vendure-plugin-opensalestax/v/1.4.0>

CP-9 first-class shipping has landed. The release adds
`ostaxShippingCalculator`: a new Vendure `ShippingCalculator`
(code `ostax-destination-shipping`) that pulls shipping tax from
the engine via the SDK's new top-level `shipping` field
(`@ejosterberg/opensalestax` ^0.3.0, engine v0.59.0+). The
existing `OstaxTaxLineStrategy` is unchanged — line tax flows
through it, shipping tax flows through the new calculator.

Live engine spot-check confirms correct per-state behavior:
- MN ($100 items + $12.50 shipping): shipping taxed at 9.025%,
  reason "MN taxes shipping when items are taxable (MN Stat
  297A.61 subd 7)."
- NV: shipping at 0%, reason "NV exempts separately-stated
  shipping (NRS 372.025)."
- MO with `separately_stated: true`: shipping at 0%, reason
  "MO exempts separately-stated shipping."

## What to start on next

**Concrete next move: pick from the v-next backlog below.** The
highest-priority item is **Vendure Hub listing submission** (ADR-003
deferred it from v1.0 → unblocked since v1.1.0; still not done).
If Eric instead wants to wire the engine's `coverage_warning`
into the admin UI or surface Test Connection enhancements, ask
him which first.

## v-next backlog (priority order)

1. **Vendure Hub listing submission** (per ADR-003) — open a
   PR or issue at the Vendure project requesting a curated
   listing entry. Provide: GitHub repo URL, NPM package URL,
   short description, screenshots if any, maintainer contact
   (`ejosterberg@gmail.com`). Lead time ~weeks.
2. **Coverage-warning surface in admin UI / logs** — engine
   v0.59.0+ returns `coverage_warning` on `/v1/calculate` when
   a request hits a jurisdiction with stale rate data. SDK
   v0.3.0 exposes this as `CalculationResult.coverageWarning`.
   Currently logged at debug; expose to admins via a UI
   extension or surface in the Test Connection flow.
3. **Request-scoped batch caching** — N order lines = N OST
   round-trips today (line strategy) PLUS one more for the
   shipping calculator. Hold a `WeakMap<RequestContext,
   Map<lineKey, CalculateResponse>>` keyed by request, collapse
   per-line calls to one batch per request. Net benefit: at
   typical 200ms RTT and a 5-line cart, drops ~1200ms of
   per-checkout latency to 200ms.
4. **Embedded admin-UI panel** via Vendure UI extensions —
   "Test Connection" button that calls the OST `/v1/health`
   + `/v1/capabilities` endpoints, plus a per-state-rate-lookup
   test screen. Show the `shippingFirstClass` flag prominently
   so merchants know whether to enable the new
   `ostaxShippingCalculator`.
5. **Operator telemetry** — counters: last successful calc
   timestamp, failure streak count, average latency, jurisdiction
   coverage. Surface via Vendure's job-queue events or a UI
   extension.
6. **GraphQL-typed strategy hooks** — Vendure auto-generates
   GraphQL types via codegen; add a generated baseline so
   downstream subclasses can extend with type safety.

## Standing rules

- Apache-2.0; DCO sign-off mandatory; no AI co-author trailers
- Constitution §5: USD-only; non-US / non-USD = empty `TaxLine[]`
  (Vendure default tax-rate pipeline takes over)
- Constitution §8: fail-soft default; fail-hard opt-in via env
  / plugin option
- Constitution §7: plugin trusts options from
  `OpenSalesTaxPlugin.init(...)` + `process.env`; no inbound
  auth surface to verify
- Run `npm run check` before every commit; CI gates the merge

## Pre-flight for a fresh session

1. `cat specs/constitution.md` — non-negotiables
2. `cat specs/current-state.md` — what's shipped
3. `cat specs/handoff.md` — this file
4. `git log --oneline -10`
5. `gh run list --branch main --limit 3`
6. Read most recent `specs/security/audit-*.md`
7. Pick up at the v1.1 item that interests you (or that Eric
   names) — most should already have a research note in
   `specs/research/` or be derivable from this file's queue
