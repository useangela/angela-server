// Integration snippets per stack, mirroring the published SDKs.
//
// DUPLICATION WARNING: these snippets are a second copy of code that also lives
// in the docs site (fin-integrity-docs) — node.md, python.md, express.md,
// medusa.md, django.md, fastapi.md, nestjs.md and guide/disputes-and-subscriptions.md.
// There is no mechanism keeping the two in sync, so they drift silently and a
// reader of one never learns the other disagrees. Any change to an SDK's public
// surface has to be made in BOTH places, and any signature here must be checked
// against the SDK source rather than against the other copy.

export interface Stack {
  id: string;
  label: string;
  lang: string; // shiki language for the main snippet
  install: string;
  code: string;
}

export const STACKS: Stack[] = [
  {
    id: "node",
    label: "Node.js",
    lang: "ts",
    install: "npm install @fin-integrity/node stripe",
    code: `import Stripe from "stripe";
import { init, instrumentStripe } from "@fin-integrity/node";

const fi = init({
  apiKey: process.env.FIN_INTEGRITY_KEY,
  // The SDK never throws into your money path — this is its only way to tell
  // you something failed, including events ingest rejected inside a 2xx batch.
  onError: (err) => logger.error({ err }, "fin-integrity"),
});

// 1) processor side — wrap your Stripe client and it's captured automatically
const stripe = instrumentStripe(new Stripe(process.env.STRIPE_KEY), fi);
await stripe.charges.create({
  amount: 4999,
  currency: "usd",
  metadata: { reference: "order_10432" },
});

// 2) ledger side — record where you write to your own books
fi.ledger.record({
  type: "payment",
  reference: "order_10432",        // the shared key both sides agree on
  external_id: journalEntry.id,
  amount: { minor: 4999, currency: "usd" },
});

// 3) a dispute — money out against a charge. Only "lost" is settled money-out;
//    send each transition (needs_response -> under_review -> won | lost).
fi.processor.record({
  type: "dispute",
  reference: "order_10432",        // same key the charge used
  external_id: "dp_123",
  parentExternalId: "ch_123",      // the charge this dispute acts on
  amount: { minor: 4999, currency: "usd" },
  status: "lost",
});

// 4) a subscription — NOT money movement. It's the container a charge is
//    expected to arrive in, which is what makes a period that never billed
//    detectable. Re-send it on every renewal / status change.
fi.processor.recordSubscription({
  external_id: "sub_123",
  status: "active",                // active|past_due|canceled|paused|trialing
  amount: { minor: 4999, currency: "usd" },
  interval: "month",
  currentPeriodEnd: new Date("2026-07-10T00:00:00Z"),
});

// …and the renewal's charge MUST carry subscriptionId, or reconciliation can't
// match it and sub_123 looks unpaid every single period.
fi.processor.record({
  type: "payment",
  reference: "order_10999",
  external_id: "ch_456",
  amount: { minor: 4999, currency: "usd" },
  subscriptionId: "sub_123",
  status: "succeeded",
});

await fi.flush(); // in serverless, drain before the function returns`,
  },
  {
    id: "express",
    label: "Express",
    lang: "ts",
    install: "npm install @fin-integrity/node @fin-integrity/express stripe",
    code: `import express from "express";
import Stripe from "stripe";
import { init } from "@fin-integrity/node";
import { stripeWebhookHandler, flushOnResponse } from "@fin-integrity/express";

const fi = init({
  apiKey: process.env.FIN_INTEGRITY_KEY,
  onError: (err) => logger.error({ err }, "fin-integrity"), // rejections land here
});
const stripe = new Stripe(process.env.STRIPE_KEY);
const app = express();

// Stripe needs the RAW body to verify the signature — mount before express.json()
// Maps payments, refunds, disputes, subscriptions and invoice.paid for you —
// including the subscriptionId tag on renewal charges.
app.post(
  "/webhooks/stripe",
  express.raw({ type: "application/json" }),
  stripeWebhookHandler(fi, { stripe, secret: process.env.STRIPE_WEBHOOK_SECRET }),
);

app.use(express.json());
app.use(flushOnResponse(fi)); // drain queued events at end of request

app.post("/checkout", async (req, res) => {
  // …write to your ledger…
  fi.ledger.record({
    type: "payment",
    reference: req.body.reference,
    external_id: \`journal_\${req.body.reference}\`,
    amount: { minor: req.body.amountMinor, currency: req.body.currency },
  });
  res.json({ ok: true });
});`,
  },
  {
    id: "nestjs",
    label: "NestJS",
    lang: "ts",
    install: "npm install @fin-integrity/node @fin-integrity/nestjs",
    code: `import { Module, Controller, Post, Body } from "@nestjs/common";
import { FinIntegrityModule } from "@fin-integrity/nestjs";
import { FinIntegrityClient } from "@fin-integrity/node";

@Module({
  imports: [
    // global — inject FinIntegrityClient anywhere without re-importing
    FinIntegrityModule.forRoot({ apiKey: process.env.FIN_INTEGRITY_KEY }),
  ],
  controllers: [CheckoutController],
})
export class AppModule {}

@Controller("checkout")
export class CheckoutController {
  constructor(private readonly fi: FinIntegrityClient) {}

  @Post()
  async create(@Body() body: { reference: string; amountMinor: number; currency: string }) {
    this.fi.ledger.record({
      type: "payment",
      reference: body.reference,
      external_id: \`journal_\${body.reference}\`,
      amount: { minor: body.amountMinor, currency: body.currency },
    });
    return { ok: true };
  }
}

// No Stripe webhook adapter ships here — nothing maps Stripe's dispute /
// subscription / invoice.paid events for you. Verify the signature in your own
// controller and call the core methods:
//
//   this.fi.processor.record({
//     type: "dispute", reference: "order_10432", external_id: "dp_123",
//     parentExternalId: "ch_123",              // the charge it acts on
//     amount: { minor: 4999, currency: "usd" },
//     status: "lost",                          // only "lost" is money-out
//   });
//
//   this.fi.processor.recordSubscription({
//     external_id: "sub_123", status: "active",
//     amount: { minor: 4999, currency: "usd" }, interval: "month",
//     currentPeriodEnd: new Date("2026-07-10T00:00:00Z"),
//   });
//
// Tag renewal charges with subscriptionId, or every subscription looks unpaid.`,
  },
  {
    id: "medusa",
    label: "Medusa",
    lang: "ts",
    install: "npm install @fin-integrity/node @fin-integrity/medusa",
    code: `// src/subscribers/fin-integrity.ts
import { init } from "@fin-integrity/node";
import {
  captureMedusaPayment,
  captureMedusaRefund,
  captureMedusaDispute,
  captureMedusaSubscription,
} from "@fin-integrity/medusa";
import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework";

const fi = init({ apiKey: process.env.FIN_INTEGRITY_KEY });

export default async function paymentHandler({ event, container }: SubscriberArgs<{ id: string }>) {
  const payment = await container
    .resolve("payment")
    .retrievePayment(event.data.id, { relations: ["payment_collection"] });

  const money = {
    orderId: payment.payment_collection?.id ?? payment.id, // reconciliation reference
    externalId: payment.id,
    amountMinor: Number(payment.amount),
    currency: payment.currency_code,
    status: "captured",
    // Tag renewal charges with the plan they belong to. Without it the plan
    // looks unpaid and fires a false incident every period.
    // subscriptionId: "sub_123",
  };

  if (event.name === "payment.captured") captureMedusaPayment(fi, money);
  if (event.name === "refund.created") captureMedusaRefund(fi, money);

  await fi.flush();
}

export const config: SubscriberConfig = { event: ["payment.captured", "refund.created"] };

// A chargeback from your processor, keyed to the order it acts on. Only "lost"
// is settled money-out; the rest record progress without moving money.
//   captureMedusaDispute(fi, {
//     orderId: "order_10432", externalId: "dp_123",
//     paymentExternalId: "pay_123",            // the payment it acts on
//     amountMinor: 4999, currency: "usd", status: "lost",
//   });
//
// A recurring plan — not money movement, but the container a charge is expected
// in. Emit it on every change so currentPeriodEnd stays current.
//   captureMedusaSubscription(fi, {
//     subscriptionId: "sub_123", status: "active",
//     amountMinor: 4999, currency: "usd", interval: "month",
//     currentPeriodEnd: new Date("2026-07-10T00:00:00Z"),
//   });`,
  },
  {
    id: "python",
    label: "Python",
    lang: "python",
    install: "pip install fin-integrity",
    code: `import os
from datetime import datetime, timezone
from fin_integrity import init, RejectedEventsError


def on_error(err):
    # The SDK never raises into your money path — this is its only way to tell
    # you something failed, including events ingest rejected inside a 2xx batch.
    if isinstance(err, RejectedEventsError):
        logger.error("fin-integrity rejected %d/%d events: %s",
                     len(err.rejected), err.batch_size, err)
    else:
        logger.error("fin-integrity: %s", err)


fi = init(api_key=os.environ["FIN_INTEGRITY_KEY"], on_error=on_error)

# 1) processor side — what actually moved
fi.processor.record(
    type="payment",
    source="stripe",
    reference="order_10432",     # the shared key both sides agree on
    external_id="ch_123",
    amount_minor=4999,
    currency="usd",
    status="succeeded",
)

# 2) ledger side — your own books
fi.ledger.record(
    type="payment",
    reference="order_10432",
    external_id="journal_5001",
    amount_minor=4999,
    currency="usd",
)

# 3) a dispute — money out against a charge. Only "lost" is settled money-out;
#    send each transition (needs_response -> under_review -> won | lost).
fi.processor.record(
    type="dispute",
    reference="order_10432",         # same key the charge used
    external_id="dp_123",
    parent_external_id="ch_123",     # the charge this dispute acts on
    amount_minor=4999,
    currency="usd",
    status="lost",
)

# 4) a subscription — NOT money movement. It's the container a charge is
#    expected to arrive in, which is what makes a period that never billed
#    detectable. Re-send it on every renewal / status change.
fi.processor.record_subscription(
    external_id="sub_123",
    amount_minor=4999,
    currency="usd",
    status="active",                 # active|past_due|canceled|paused|trialing
    interval="month",
    current_period_end=datetime(2026, 7, 10, tzinfo=timezone.utc),
)

# …and the renewal's charge MUST carry subscription_id, or reconciliation can't
# match it and sub_123 looks unpaid every single period.
fi.processor.record(
    type="payment",
    reference="order_10999",
    external_id="ch_456",
    amount_minor=4999,
    currency="usd",
    subscription_id="sub_123",
    status="succeeded",
)

fi.flush()  # short-lived script: send before exit`,
  },
  {
    id: "django",
    label: "Django",
    lang: "python",
    install: "pip install fin-integrity-django",
    code: `# settings.py
INSTALLED_APPS = [
    # …
    "fin_integrity_django",
]

FIN_INTEGRITY = {"api_key": os.environ["FIN_INTEGRITY_KEY"]}
STRIPE_WEBHOOK_SECRET = os.environ["STRIPE_WEBHOOK_SECRET"]

# urls.py — records processor payments, refunds, disputes and subscriptions
# automatically, including the subscription_id tag on invoice.paid renewals.
from django.urls import path
from fin_integrity_django.views import stripe_webhook

urlpatterns = [path("webhooks/stripe/", stripe_webhook)]

# anywhere you post to your books
from fin_integrity_django import get_client

get_client().ledger.record(
    type="payment",
    reference=order.reference,      # same reference as the Stripe metadata
    external_id=journal_entry.id,
    amount_minor=order.total_minor,
    currency=order.currency,
)`,
  },
  {
    id: "fastapi",
    label: "FastAPI",
    lang: "python",
    install: "pip install fin-integrity-fastapi",
    code: `import os
from fastapi import FastAPI
from fin_integrity_fastapi import (
    create_stripe_webhook_router,
    finintegrity_lifespan,
    get_client,
)

app = FastAPI(
    lifespan=finintegrity_lifespan(api_key=os.environ["FIN_INTEGRITY_KEY"]),
)

# records processor payments, refunds, disputes and subscriptions at
# POST /webhooks/stripe — including the subscription_id tag on invoice.paid
app.include_router(
    create_stripe_webhook_router(secret=os.environ["STRIPE_WEBHOOK_SECRET"]),
)

@app.post("/checkout")
def checkout(reference: str, amount_minor: int, currency: str):
    # …write to your ledger…
    get_client().ledger.record(
        type="payment",
        reference=reference,
        external_id=f"journal_{reference}",
        amount_minor=amount_minor,
        currency=currency,
    )
    return {"ok": True}`,
  },
  {
    id: "browser",
    label: "Browser",
    lang: "ts",
    install: "npm install @fin-integrity/browser",
    code: `import { init } from "@fin-integrity/browser";

// A PUBLISHABLE key (fi_pk_…) — safe to ship in client code.
const fi = init({ publicKey: "fi_pk_test_…" });

// 1) start a traced checkout and keep the trace id
const traceId = fi.startCheckout({ reference: "order_10432" });

// 2) hand it to the payment so the backend shares it
await stripe.confirmPayment({
  // …
  metadata: { reference: "order_10432", trace_id: traceId },
});

// 3) breadcrumbs along the way
fi.breadcrumb("redirect_to_processor");
fi.breadcrumb("client_confirmed");

// Then pass the SAME traceId to your backend record():
//   fi.processor.record({ …, traceId })`,
  },
];
