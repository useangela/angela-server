# Bilevel Autoresearch → fin-integrity: grounded implementation plan

Turning the research initiatives into concrete work **against the code as actually written** (verified file:line references, not the research agents' assumptions). See [`bilevel-autoresearch-research.md`](./bilevel-autoresearch-research.md) for the source synthesis.

## The correction that reorders everything

The research assumed fin-integrity already has analyst **dispositions** (true-positive / false-positive / duplicate) as ground truth. **It does not.** Verified:

- `incident_status` enum is `('open','resolved','reopened','ignored')` — no true/false-positive label. (`supabase/migrations/0001_init.sql:34`)
- `resolved` is set **automatically** by the engine's auto-resolve — any open incident not re-emitted this run is flipped to `resolved` (`services/reconcile/src/handler.ts` ~L128–139). So `resolved` means "the data stopped triggering the rule," **not** "a human confirmed it was real."
- The incidents UI is **display-only** — `apps/web/app/(dashboard)/incidents/page.tsx` has no actions file, no resolve/ignore control.

**Implication:** there is no honest fitness signal today. Every mechanism-level initiative that "learns from dispositions" is blocked on first *creating* that signal. So Initiative 0 splits into **0a (capture labels)** before **0b (shadow-eval harness)**, and 0a is the true critical path.

The one big enabler, also verified: **`reconcile()` is pure** — `events, ledgers, opts` in, incidents out, all time/config via `opts` (`engine.ts:60`). A shadow harness can replay history through candidate engine variants with zero infrastructure.

---

## Initiative 0a — Capture analyst dispositions (the real prerequisite)

**Current state.** No disposition column; no UI to set one; `resolved` is machine-set.

**Plan.**
1. Migration `0005_dispositions.sql`: add `disposition` enum `('unreviewed','true_positive','false_positive','duplicate','wont_fix')` default `'unreviewed'`, plus `disposed_by uuid`, `disposed_at timestamptz`, `disposition_note text` on `incidents`. Add index `(workspace_id, disposition)`.
2. Server action `apps/web/app/(dashboard)/incidents/actions.ts`: `setDisposition(incidentId, disposition, note)` — RLS-scoped, records `disposed_by = auth.uid()`.
3. Incident row UI: a small disposition control (👍 real / 👎 false positive / ⧉ duplicate) on each incident in `incidents/page.tsx`.
4. **Decouple auto-resolve from disposition** in `handler.ts`: keep auto-resolve for `status`, but never overwrite a human `disposition`. A resurfaced incident that was labeled `false_positive` should stay labeled (and ideally be auto-suppressed — see 0b).

**Level:** artifact/infrastructure. **Gate:** none (additive). **Effort:** ~0.5–1 day. **Payoff:** creates the supervised signal every mechanism-level step below depends on. Nothing else is safe or measurable without it.

---

## Initiative 0b — Disposition-labeled shadow-eval harness

**Current state.** `reconcile()` is pure and already unit-tested (`engine.test.ts`). No replay/scoring harness exists.

**Plan.**
1. `services/reconcile/src/shadow.ts`: load a workspace's historical `financial_events` + `ledger_entries` (read-only), run `reconcile()` with a **candidate** `EngineOptions`/comparator, and diff the produced incidents against the **labeled** set from 0a.
2. Metrics module: precision, recall, and false-positive rate **per rule type**, plus MTTR proxy, scored on a **frozen holdout** of labeled incidents (never the set the candidate was tuned on).
3. CLI: `pnpm --filter @fin/reconcile shadow <workspaceId> --variant <name>` prints a metrics table and a diff (new FPs introduced / true incidents lost).
4. Wire it so any change to the engine can be evaluated *before* it touches the live `incidents` table.

**Level:** mechanism-enabling infrastructure. **Gate:** itself the gate for 1–3. **Effort:** ~1–2 days. **Payoff:** replaces the paper's fatal efficacy-blind `IMPORT_OK` gate with an honest, ground-truth fitness function — the single most important lesson from the critique.

---

## Initiative 1 — `amount_mismatch` tolerance / fee-net comparator (highest ROI)

**Current state — verified.** Rule 4 compares with **exact equality and no tolerance**: `else if (lg.amount_minor !== ev.amount_minor)` (`engine.ts:182`). FX rounding, Stripe fee deduction (ledger booked net-of-fee), and partial captures will almost all surface here as false positives.

**Plan.**
1. Introduce a comparator seam in `engine.ts`: `amountsReconcile(ev, lg, policy): { ok: boolean; reason: string }` replacing the raw `!==`. Policies, in order of ambition:
   - `exact` (current behavior — default, no regression).
   - `tolerance`: per-currency epsilon (e.g. ≤ `max(1 minor unit, round(0.5 bp))`) for FX rounding.
   - `fee_net`: if the event carries a processor fee (`metadata.fee_minor` or Stripe balance-transaction fee), test `ev.amount_minor - fee == lg.amount_minor` (gross-vs-net booking).
2. Record the matched policy + residual in `evidence` so incidents stay auditable ("matched under fee_net; residual 0").
3. Extend `engine.test.ts` with fee-net and rounding fixtures.
4. **Validate via 0b**: shadow-run each policy against labeled history; keep a policy only if precision/recall improve on the frozen holdout.

**Level:** mechanism-level (outer loop chooses the comparator) but **bounded to one rule** — the safe place to learn the loop on money logic. **Gate:** 0b shadow metrics + human review. **Effort:** ~1–2 days. **Payoff:** likely the single largest false-positive reduction; every step is measurable against real labels.

---

## Initiative 2 — Timing-guard tuning via contextual bandit (NOT code-gen)

**Current state — verified.** `gracePeriodHours` is a **single global scalar** from `env.RECONCILE_GRACE_PERIOD_HOURS` (default 26; `env.ts:26`), applied uniformly (`engine.ts:114`). This is the paper's **L1.5 surface — where it got no reliable gain**, and Stripe deliberately keeps such thresholds static.

**Plan.**
1. Make the grace period a **per-workspace (later per-payment-method)** value: column on `workspaces` or a small `reconcile_policy` table, read into `EngineOptions`.
2. Learn it with a **contextual bandit**, not an LLM: reward = "incident that was later auto-resolved within X hours" (a premature-flag signal already latent in run history). Arms = candidate grace windows.
3. Never point a code-writing loop at this scalar — the paper's clearest empirical signal is that structural code (L2) helps and parameter nudging (L1.5) doesn't; match the tool to the surface.

**Level:** artifact/parameter (L1.5), correctly matched to a bandit. **Gate:** shadow-replay premature-flag rate. **Effort:** ~2–3 days. **Payoff:** fewer premature "missing" incidents on slow-settling merchants, with no self-modifying-code blast radius.

---

## Initiative 3 — New rule classes behind a human gate (highest value, highest risk)

**Current state.** Fixed 5-rule engine (`incident_type` enum, `0001_init.sql:26`). Whole classes are uncovered: disputes/chargebacks (reversal with no ledger entry), payout-timing splits, partial-refund aggregation (N refunds summing to one ledger credit).

**Plan.**
1. Only after 0–1 prove the shadow pipeline. Mine the dominant **residual** false-negative class from labeled data.
2. Outer loop proposes a new rule **as code** against the pure engine interface. Direct real analogues: ADÉ / RuleGenie (LLM-generated SIEM detection rules with syntax validation + shadow hunts).
3. **Hard requirements** (the paper's cautionary tale, Section 4c): generated rule is a *proposal* → shadow/canary → precision-recall gate on frozen holdout → **human approval** → full provenance (which loop iteration authored which rule, for SOC 2). Compile-check + auto-revert verifies code *runs*, not that it's *correct* — insufficient for money logic.

**Level:** mechanism-level (code carrier). **Gate:** shadow + human approval + provenance. **Effort:** ~1 week per rule class. **Payoff:** covers incident classes the fixed engine can't see.

---

## Initiative 4 — SDK ergonomics: aim at carriers, never the API

**Current state.** 7 semver-locked packages (Node/Express/NestJS/Medusa/Python/Django/FastAPI). Editing signatures breaks downstream consumers.

**Plan.** Point the loop at **carriers**, not the breaking API:
1. **Cross-SDK parity checker**: diff the 7 public surfaces (record fields, config keys) and flag drift — the `RecordInput` shape and config options should stay aligned across languages.
2. Example/quickstart generation driven by real integration-error traces (which params users pass wrong).
3. A self-improving "integration linter" skill.

**Level:** mechanism-level on prompt/skill/workflow carriers; not the API. **Gate:** CI. **Effort:** ~2–3 days for the parity checker. **Payoff:** guaranteed cross-SDK consistency, zero breaking-change risk — a low-blast-radius place to build loop confidence.

---

## Initiative 5 — Docs freshness as a drift-detecting evaluator

**Current state.** VitePress docs (`fin-integrity-docs`) with many hand-written code snippets. No mechanism keeps them in sync with the SDK builds.

**Plan.**
1. Evaluator that extracts every code snippet + API claim from the `.md` files, type-checks/executes them against the current SDK build **in CI**, and files a drift incident + proposed patch.
2. The loop improves the *extraction/verification mechanism* as new doc shapes appear. Analogues: DocAgent, Mintlify PR-driven regeneration.

**Level:** mechanism-level on the evaluator carrier. **Gate:** CI (release-gating). **Effort:** ~2 days. **Payoff:** turns doc rot into a release gate; the drift-checker is itself reusable.

---

## Initiative 6 — My own build/review loop (the recursive frontier)

**Current state.** `/code-review`, `/verify`, `/simplify` skills + `CLAUDE.md` are the inner loop; today they're static.

**Plan.** When a bug escapes review, reflect on the trace and **evolve the review rubric / `CLAUDE.md` rule / skill prompt** so that *class* is caught next time (GEPA-style reflective prompt evolution — natural-language reflection on trajectories, keep a Pareto front of prompt candidates). Model stays fixed; evolve prompts/memory/workflow.

**Level:** mechanism-level on prompt/workflow carriers — the L2-improving-L2 frontier. **Gate:** the escaped-bug must become a standing check. **Effort:** continuous. **Payoff:** compounding review quality on money-moving code.

---

## Sequencing

```
0a (capture dispositions)  →  0b (shadow harness)  →  1 (fee-net comparator)
                                                         │
                          2 (bandit grace period) ───────┤  (parallel)
                          4, 5 (SDK parity, docs drift) ─┘  (low-risk, build confidence)
                                                         │
                                                         ▼
                                              3 (new rule classes, human-gated)   [last]
                          6 (evolve my own review loop)  ......................   [continuous]
```

**Rule of thumb from the paper:** diagnose the bottleneck first (read the trace), then pick the carrier — scalar thresholds → bandit; structural gaps → gated code; DX/docs → carrier edits, never the breaking API. Learn the loop on docs/review and a *bounded* money surface (Initiative 1) before pointing anything self-modifying at the full engine.
