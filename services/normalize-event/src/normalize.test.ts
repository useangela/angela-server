import { describe, it, expect } from "vitest";
import { normalizeStripeEvent } from "./normalize";

describe("normalizeStripeEvent", () => {
  it("maps a charge.succeeded to a payment on the charge id", () => {
    const row = normalizeStripeEvent({
      type: "charge.succeeded",
      data: {
        object: {
          id: "ch_1",
          object: "charge",
          amount: 2000,
          currency: "USD",
          created: 1720742400,
          status: "succeeded",
          refunded: false,
          amount_refunded: 0,
        },
      },
    });
    expect(row).toEqual({
      event_type: "payment",
      external_id: "ch_1",
      parent_external_id: null,
      amount_minor: 2000,
      currency: "usd",
      status: "succeeded",
      occurred_at: new Date(1720742400 * 1000).toISOString(),
    });
  });

  it("prefers latest_charge for a payment_intent", () => {
    const row = normalizeStripeEvent({
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: "pi_1",
          object: "payment_intent",
          latest_charge: "ch_9",
          amount: 5000,
          amount_received: 5000,
          currency: "eur",
          created: 1720742400,
          status: "succeeded",
        },
      },
    });
    expect(row?.external_id).toBe("ch_9");
    expect(row?.event_type).toBe("payment");
    expect(row?.currency).toBe("eur");
  });

  it("maps a refund and links the parent charge", () => {
    const row = normalizeStripeEvent({
      type: "refund.created",
      data: {
        object: {
          id: "re_1",
          object: "refund",
          charge: "ch_1",
          amount: 500,
          currency: "usd",
          created: 1720742400,
          status: "succeeded",
        },
      },
    });
    expect(row).toMatchObject({
      event_type: "refund",
      external_id: "re_1",
      parent_external_id: "ch_1",
      amount_minor: 500,
    });
  });

  it("marks a fully-refunded charge as refunded", () => {
    const row = normalizeStripeEvent({
      type: "charge.refunded",
      data: {
        object: {
          id: "ch_2",
          object: "charge",
          amount: 2000,
          amount_refunded: 2000,
          refunded: true,
          currency: "usd",
          created: 1720742400,
          status: "succeeded",
        },
      },
    });
    expect(row?.status).toBe("refunded");
  });

  it("returns null for unmappable event types", () => {
    expect(
      normalizeStripeEvent({
        type: "customer.created",
        data: { object: { id: "cus_1", object: "customer" } },
      }),
    ).toBeNull();
  });
});
