import { describe, it, expect } from "vitest";
import type { FinancialEvent, LedgerEntry } from "@fin/shared";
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
