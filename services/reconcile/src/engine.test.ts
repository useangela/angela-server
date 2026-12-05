import { describe, it, expect } from "vitest";
import type { FinancialEvent, LedgerEntry, Subscription } from "@angela/shared";
import { reconcile } from "./engine";

const WS = "00000000-0000-0000-0000-000000000001";

function ev(p: Partial<FinancialEvent> & { id: string; external_id: string }): FinancialEvent {
  return {
    workspace_id: WS,
    source: "stripe",
    event_type: "payment",
    parent_external_id: null,
    amount_minor: 1000,
    fee_minor: null,
    currency: "usd",
    status: "succeeded",
    occurred_at: "2026-07-08T10:00:00Z",
    reconciled_at: null,
    raw_event_id: null,
    created_at: "2026-07-08T10:00:00Z",
    updated_at: "2026-07-08T10:00:00Z",
    ...p,
  } as FinancialEvent;
}

function lg(p: Partial<LedgerEntry> & { id: string; external_ref: string }): LedgerEntry {
  return {
    workspace_id: WS,
    entry_type: "payment",
    amount_minor: 1000,
    currency: "usd",
    // Ledger coverage extends past the events (07-08), so the coverage-watermark
    // guard doesn't suppress genuine "missing" incidents for that day.
    occurred_at: "2026-07-10T12:00:00Z",
    import_batch_id: "batch",
    source_filename: "ledger.csv",
    source_row_num: 1,
    created_at: "2026-07-08T00:00:00Z",
    updated_at: "2026-07-08T00:00:00Z",
    ...p,
  } as LedgerEntry;
}

function sub(p: Partial<Subscription> & { external_id: string }): Subscription {
  return {
    id: `s-${p.external_id}`,
    workspace_id: WS,
    environment: "test",
    source: "stripe",
    status: "active",
    interval: "month",
    amount_minor: 2000,
    currency: "usd",
    current_period_start: "2026-06-10T00:00:00Z",
    current_period_end: "2026-07-10T00:00:00Z", // ended, past the 26h grace
    trace_id: null,
    occurred_at: "2026-06-10T00:00:00Z",
    created_at: "2026-06-10T00:00:00Z",
    updated_at: "2026-06-10T00:00:00Z",
    ...p,
  } as Subscription;
}

const OPTS = { workspaceId: WS, now: new Date("2026-07-12T09:00:00Z"), gracePeriodHours: 26 };

describe("reconcile engine", () => {
  it("fires the right incidents and suppresses timing false-positives", () => {
    const events = [
      ev({ id: "e1", external_id: "ch_1", amount_minor: 2000 }), // clean
      ev({ id: "e2", external_id: "ch_dup", amount_minor: 5000 }), // clean (dup flagged via ledger)
      ev({ id: "e3", external_id: "ch_amt", amount_minor: 10000 }), // amount mismatch
      ev({ id: "e4", external_id: "ch_ccy", amount_minor: 5000, currency: "eur" }), // currency mismatch
      ev({ id: "e5", external_id: "ch_old", amount_minor: 3000 }), // genuine missing (old)
      ev({ id: "e6", external_id: "ch_new", amount_minor: 4000, occurred_at: "2026-07-12T08:30:00Z" }), // suppressed
    ];
    const ledgers = [
      lg({ id: "l1", external_ref: "ch_1", amount_minor: 2000 }),
      lg({ id: "l2a", external_ref: "ch_dup", amount_minor: 5000 }),
      lg({ id: "l2b", external_ref: "ch_dup", amount_minor: 5000 }),
      lg({ id: "l3", external_ref: "ch_amt", amount_minor: 9000 }),
      lg({ id: "l4", external_ref: "ch_ccy", amount_minor: 5000, currency: "usd" }),
    ];

    const { incidents, cleanEventIds, incidentEventIds } = reconcile(events, ledgers, OPTS);
    const byType = Object.fromEntries(incidents.map((i) => [i.type, i]));

    expect(new Set(incidents.map((i) => i.type))).toEqual(
      new Set(["duplicate_ledger", "amount_mismatch", "currency_mismatch", "payment_missing_ledger"]),
    );
    expect(incidents).toHaveLength(4);
    expect(byType.duplicate_ledger?.evidence.count).toBe(2);
    expect(byType.amount_mismatch?.evidence.delta_minor).toBe(1000);
    expect(byType.currency_mismatch?.severity).toBe("critical");
    expect(byType.payment_missing_ledger?.subject_external_id).toBe("ch_old");

    expect(new Set(cleanEventIds)).toEqual(new Set(["e1", "e2"]));
    // e6 (newer than coverage + within grace) is neither an incident nor clean.
    expect(incidentEventIds).not.toContain("e6");
    expect(cleanEventIds).not.toContain("e6");
  });

  it("suppresses missing-payment when no ledger has been imported", () => {
    const events = [ev({ id: "e1", external_id: "ch_1" })];
    const { incidents } = reconcile(events, [], OPTS);
    expect(incidents).toHaveLength(0);
  });

  it("does not flag pending/failed payments as missing", () => {
    const events = [
      ev({ id: "e1", external_id: "ch_pending", status: "pending" }),
      ev({ id: "e2", external_id: "ch_failed", status: "failed" }),
    ];
    const ledgers = [lg({ id: "l1", external_ref: "ch_other" })];
    const { incidents } = reconcile(events, ledgers, OPTS);
    expect(incidents).toHaveLength(0);
  });

  it("produces stable dedupe keys across runs", () => {
    const events = [ev({ id: "e1", external_id: "ch_amt", amount_minor: 10000 })];
    const ledgers = [lg({ id: "l3", external_ref: "ch_amt", amount_minor: 9000 })];
    const a = reconcile(events, ledgers, OPTS);
    const b = reconcile(events, ledgers, OPTS);
    expect(a.incidents[0]?.dedupe_key).toBe(b.incidents[0]?.dedupe_key);
    expect(a.incidents[0]?.dedupe_key).toContain("amt:");
  });
});

describe("disputes (Rule 6)", () => {
  const ledgers = [lg({ id: "l1", external_ref: "ch_other" })]; // non-empty ledger

  it("a LOST dispute with no ledger entry is an incident", () => {
    const events = [ev({ id: "e1", external_id: "dp_1", event_type: "dispute", status: "lost", amount_minor: 4999 })];
    const { incidents } = reconcile(events, ledgers, OPTS);
    expect(incidents.map((i) => i.type)).toEqual(["missing_dispute"]);
    expect(incidents[0]?.severity).toBe("high");
  });

  it("a WON dispute is not missing — the funds came back, nothing to book", () => {
    const events = [ev({ id: "e1", external_id: "dp_1", event_type: "dispute", status: "won" })];
    const { incidents } = reconcile(events, ledgers, OPTS);
    expect(incidents).toHaveLength(0);
  });

  it("an open dispute (needs_response) hasn't moved money yet", () => {
    const events = [ev({ id: "e1", external_id: "dp_1", event_type: "dispute", status: "needs_response" })];
    const { incidents } = reconcile(events, ledgers, OPTS);
    expect(incidents).toHaveLength(0);
  });

  it("a lost dispute booked in the ledger reconciles clean", () => {
    const events = [ev({ id: "e1", external_id: "dp_1", event_type: "dispute", status: "lost", amount_minor: 4999 })];
    const booked = [lg({ id: "l1", external_ref: "dp_1", entry_type: "dispute", amount_minor: 4999 })];
    const { incidents, cleanEventIds } = reconcile(events, booked, OPTS);
    expect(incidents).toHaveLength(0);
    expect(cleanEventIds).toEqual(["e1"]);
  });

  it("a booked dispute with the wrong amount still surfaces as a mismatch", () => {
    const events = [ev({ id: "e1", external_id: "dp_1", event_type: "dispute", status: "lost", amount_minor: 4999 })];
    const booked = [lg({ id: "l1", external_ref: "dp_1", entry_type: "dispute", amount_minor: 4000 })];
    const { incidents } = reconcile(events, booked, OPTS);
    expect(incidents.map((i) => i.type)).toEqual(["amount_mismatch"]);
  });
});

describe("subscriptions (Rule 7)", () => {
  it("an active subscription whose period ended with no charge is uncollected revenue", () => {
    const { incidents } = reconcile([], [], { ...OPTS, subscriptions: [sub({ external_id: "sub_1" })] });
    expect(incidents.map((i) => i.type)).toEqual(["missing_subscription_charge"]);
    expect(incidents[0]?.evidence.expected_minor).toBe(2000);
  });

  it("no incident when the period's charge exists", () => {
    const events = [
      ev({ id: "e1", external_id: "ch_1", subscription_id: "sub_1", occurred_at: "2026-07-09T00:00:00Z" }),
    ];
    const { incidents } = reconcile(events, [], { ...OPTS, subscriptions: [sub({ external_id: "sub_1" })] });
    expect(incidents).toHaveLength(0);
  });

  it("a charge from a PREVIOUS period doesn't excuse this one", () => {
    const events = [
      ev({ id: "e1", external_id: "ch_1", subscription_id: "sub_1", occurred_at: "2026-05-01T00:00:00Z" }),
    ];
    const { incidents } = reconcile(events, [], { ...OPTS, subscriptions: [sub({ external_id: "sub_1" })] });
    expect(incidents.map((i) => i.type)).toEqual(["missing_subscription_charge"]);
  });

  it("canceled / paused / trialing subscriptions are owed nothing", () => {
    for (const status of ["canceled", "paused", "trialing"] as const) {
      const { incidents } = reconcile([], [], { ...OPTS, subscriptions: [sub({ external_id: "sub_1", status })] });
      expect(incidents, status).toHaveLength(0);
    }
  });

  it("a period that only just ended is inside the grace window", () => {
    const justEnded = sub({ external_id: "sub_1", current_period_end: "2026-07-12T08:00:00Z" });
    const { incidents } = reconcile([], [], { ...OPTS, subscriptions: [justEnded] });
    expect(incidents).toHaveLength(0);
  });

  it("each missed cycle gets its own dedupe key", () => {
    const a = reconcile([], [], { ...OPTS, subscriptions: [sub({ external_id: "sub_1", current_period_end: "2026-06-10T00:00:00Z" })] });
    const b = reconcile([], [], { ...OPTS, subscriptions: [sub({ external_id: "sub_1", current_period_end: "2026-07-10T00:00:00Z" })] });
    expect(a.incidents[0]?.dedupe_key).not.toBe(b.incidents[0]?.dedupe_key);
  });
});

describe("amount-match policy (Rule 4)", () => {
  const events = [ev({ id: "e1", external_id: "ch_1", amount_minor: 10000 })];

  it("exact policy (default): a 1-minor-unit difference is an incident", () => {
    const ledgers = [lg({ id: "l1", external_ref: "ch_1", amount_minor: 9999 })];
    const { incidents, cleanEventIds } = reconcile(events, ledgers, OPTS);
    expect(incidents.map((i) => i.type)).toEqual(["amount_mismatch"]);
    expect(cleanEventIds).toHaveLength(0);
  });

  it("tolerance policy: FX rounding within epsilon reconciles as clean", () => {
    const ledgers = [lg({ id: "l1", external_ref: "ch_1", amount_minor: 9999 })];
    const opts = { ...OPTS, amountPolicy: { toleranceMinMinor: 2 } };
    const { incidents, cleanEventIds } = reconcile(events, ledgers, opts);
    expect(incidents).toHaveLength(0);
    expect(cleanEventIds).toEqual(["e1"]);
  });

  it("tolerance policy: a difference beyond epsilon is still an incident", () => {
    const ledgers = [lg({ id: "l1", external_ref: "ch_1", amount_minor: 9000 })];
    const opts = { ...OPTS, amountPolicy: { toleranceBps: 5, toleranceMinMinor: 2 } };
    const { incidents } = reconcile(events, ledgers, opts);
    expect(incidents.map((i) => i.type)).toEqual(["amount_mismatch"]);
    expect(incidents[0]?.evidence.delta_minor).toBe(1000);
  });

  it("fee_net policy: ledger booked net-of-fee reconciles as clean", () => {
    const feeEvents = [ev({ id: "e1", external_id: "ch_1", amount_minor: 10000, fee_minor: 320 })];
    const ledgers = [lg({ id: "l1", external_ref: "ch_1", amount_minor: 9680 })]; // 10000 − 320
    const opts = { ...OPTS, amountPolicy: { feeNet: true } };
    const { incidents, cleanEventIds } = reconcile(feeEvents, ledgers, opts);
    expect(incidents).toHaveLength(0);
    expect(cleanEventIds).toEqual(["e1"]);
  });

  it("fee_net policy: still fires when the net amount does not line up", () => {
    const feeEvents = [ev({ id: "e1", external_id: "ch_1", amount_minor: 10000, fee_minor: 320 })];
    const ledgers = [lg({ id: "l1", external_ref: "ch_1", amount_minor: 9000 })]; // not 9680
    const opts = { ...OPTS, amountPolicy: { feeNet: true } };
    const { incidents } = reconcile(feeEvents, ledgers, opts);
    expect(incidents.map((i) => i.type)).toEqual(["amount_mismatch"]);
  });
});
