import { describe, it, expect } from "vitest";
import { parseLedgerCsv } from "./parse";

describe("parseLedgerCsv", () => {
  it("parses amounts to minor units and preserves in-file duplicates", () => {
    const csv = [
      "external_ref,type,amount,currency,timestamp",
      "ch_1,payment,20.00,usd,2024-07-12T00:00:00Z",
      "ch_dup,payment,50.00,usd,2024-07-11",
      "ch_dup,payment,50.00,usd,2024-07-11",
    ].join("\n");
    const { rows, errors } = parseLedgerCsv(csv);
    expect(errors).toHaveLength(0);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ external_ref: "ch_1", amount_minor: 2000, currency: "usd" });
    // duplicates kept as distinct rows (different source_row_num)
    expect(rows[1]?.source_row_num).toBe(3);
    expect(rows[2]?.source_row_num).toBe(4);
  });

  it("handles zero-decimal currencies (JPY) and thousands separators", () => {
    const csv = [
      "external_ref,type,amount,currency,timestamp",
      "ch_jpy,payment,\"1,000\",jpy,2024-07-11",
    ].join("\n");
    const { rows } = parseLedgerCsv(csv);
    expect(rows[0]).toMatchObject({ amount_minor: 1000, currency: "jpy" });
  });

  it("normalizes charge->payment and credit->refund, lowercases currency", () => {
    const csv = [
      "reference,type,amount,currency,date",
      "ch_2,Charge,10.00,USD,2024-07-11",
      "re_2,Credit,5.00,USD,2024-07-11",
    ].join("\n");
    const { rows } = parseLedgerCsv(csv);
    expect(rows[0]?.entry_type).toBe("payment");
    expect(rows[1]?.entry_type).toBe("refund");
    expect(rows[0]?.currency).toBe("usd");
  });

  it("collects bad rows instead of throwing", () => {
    const csv = [
      "external_ref,type,amount,currency,timestamp",
      "ch_ok,payment,10.00,usd,2024-07-11",
      "ch_bad,wat,10.00,usd,2024-07-11",
      ",payment,10.00,usd,2024-07-11",
    ].join("\n");
    const { rows, errors } = parseLedgerCsv(csv);
    expect(rows).toHaveLength(1);
    expect(errors).toHaveLength(2);
    expect(errors[0]?.reason).toContain("invalid type");
    expect(errors[1]?.reason).toContain("missing reference");
  });
});
