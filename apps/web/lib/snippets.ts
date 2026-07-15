// Integration snippets per stack, mirroring the published SDKs.
// Keep these in sync with the docs site (fin-integrity-docs).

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

const fi = init({ apiKey: process.env.FIN_INTEGRITY_KEY });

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

const fi = init({ apiKey: process.env.FIN_INTEGRITY_KEY });
const stripe = new Stripe(process.env.STRIPE_KEY);
const app = express();

// Stripe needs the RAW body to verify the signature — mount before express.json()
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
}`,
  },
  {
    id: "medusa",
    label: "Medusa",
    lang: "ts",
    install: "npm install @fin-integrity/node @fin-integrity/medusa",
    code: `// src/subscribers/fin-integrity.ts
import { init } from "@fin-integrity/node";
import { captureMedusaPayment, captureMedusaRefund } from "@fin-integrity/medusa";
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
  };

  if (event.name === "payment.captured") captureMedusaPayment(fi, money);
  if (event.name === "refund.created") captureMedusaRefund(fi, money);

  await fi.flush();
}

export const config: SubscriberConfig = { event: ["payment.captured", "refund.created"] };`,
  },
  {
    id: "python",
    label: "Python",
    lang: "python",
    install: "pip install fin-integrity",
    code: `import os
from fin_integrity import init

fi = init(api_key=os.environ["FIN_INTEGRITY_KEY"])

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

# urls.py — records processor payments/refunds automatically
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

# records processor payments/refunds at POST /webhooks/stripe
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
