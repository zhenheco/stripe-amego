---
name: stripe-amego-integration
description: Use when adding Stripe payments + Taiwan Amego e-invoicing to a Cloudflare Workers project (Path B — Stripe collects payment, you self-issue the TW e-invoice via Amego). Scaffolds the webhook route, D1 migration, env wiring, checkout, and fulfillment around the @zhenheco/stripe-amego library.
---

# Stripe + Amego Integration Playbook

Follow this playbook inside the user's Cloudflare Workers project. This repo is a library plus integration playbook, not an app, MCP server, ops CLI, or scaffolder binary. Adapt file paths, route style, auth, product lookup, and business side effects to the host project.

## 0. Prerequisites

Confirm the host project has:

- A Cloudflare Workers project, either Hono or plain `fetch`.
- A D1 binding for invoice state, for example `env.DB`.
- A Stripe account with `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`.
- An Amego seller account with `AMEGO_APP_KEY` and `AMEGO_MERCHANT_ID`.

Path B means Stripe collects payment and the host self-issues the Taiwan e-invoice through Amego. TWD checkout paths should collect invoice buyer data and issue Taiwan invoices. Overseas or USD paths usually skip Taiwan invoice issuance by returning `null` from the webhook `mapEvent`.

## 1. Install

Install from the GitHub repo link:

```sh
pnpm add github:zhenheco/stripe-amego
npm i github:zhenheco/stripe-amego
yarn add github:zhenheco/stripe-amego
```

The package has a `prepare` script, so `dist/` is built automatically during Git install. Import from `@zhenheco/stripe-amego`.

## 2. Env to Config

Required env names:

- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `AMEGO_APP_KEY`
- `AMEGO_MERCHANT_ID`
- `APP_BASE_URL`
- `AMEGO_ENDPOINT` optional, defaults to Amego production endpoint

Production secrets go into Cloudflare:

```sh
wrangler secret put STRIPE_SECRET_KEY
wrangler secret put STRIPE_WEBHOOK_SECRET
wrangler secret put AMEGO_APP_KEY
wrangler secret put AMEGO_MERCHANT_ID
wrangler secret put APP_BASE_URL
```

Local development can use `.dev.vars`, but only with local secret values or secret references according to the host policy. Never hardcode secrets in source, migrations, docs, logs, or tests.

Map env through the library and inject the resulting configs:

```ts
import { fromEnv } from "@zhenheco/stripe-amego";

const { stripe, amego } = fromEnv(env);
// stripe: StripeConfig | null
// amego: AmegoConfig | null
```

Both config branches are null-safe when secrets are missing. Hosts must dependency-inject `StripeConfig` and `AmegoConfig | null`; the package must not read global env itself.

## 3. D1 Migration

Use the canonical exported schema:

```ts
import { INVOICES_MIGRATION_SQL, splitSqlStatements } from "@zhenheco/stripe-amego";
```

Option A: write the schema into the host migration folder and run Wrangler:

```sh
mkdir -p migrations
node --input-type=module -e 'import { INVOICES_MIGRATION_SQL } from "@zhenheco/stripe-amego"; import { writeFileSync } from "node:fs"; writeFileSync("migrations/0001_invoices.sql", INVOICES_MIGRATION_SQL + "\n");'
wrangler d1 migrations apply DB
```

Use the host's actual D1 database name instead of `DB` if different.

Option B: execute statements from code during a controlled deploy/bootstrap step:

```ts
import { INVOICES_MIGRATION_SQL, splitSqlStatements } from "@zhenheco/stripe-amego";

for (const statement of splitSqlStatements(INVOICES_MIGRATION_SQL)) {
  await env.DB.prepare(statement).run();
}
```

## 4. Checkout Endpoint

The host owns product selection, auth, price ids, and redirect URLs. The library creates Stripe Checkout Sessions and stores the Taiwan invoice buyer snapshot in Stripe metadata.

Validate the invoice form and build the buyer:

```ts
import {
  createCreditCheckout,
  createSubscriptionCheckout,
  fromEnv,
  invoiceInputSchema,
  toInvoiceBuyer,
} from "@zhenheco/stripe-amego";

const { stripe } = fromEnv(env);
if (!stripe) return Response.json({ error: "stripe_not_configured" }, { status: 503 });

const body = await request.json();
const buyer = toInvoiceBuyer(invoiceInputSchema.parse(body.invoice));
```

One-time TWD credit purchase:

```ts
const pack = resolveHostCreditPack(body.pack); // host-defined
const session = await createCreditCheckout(stripe, {
  userId: user.id,
  pack: pack.id,
  credits: pack.credits,
  amount: pack.amountTwd,
  currency: "twd",
  buyer,
  successUrl: `${env.APP_BASE_URL}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
  cancelUrl: `${env.APP_BASE_URL}/billing/cancel`,
  productName: pack.label,
});

return Response.json({ id: session.id, url: session.url });
```

Recurring subscription:

```ts
const priceId = resolveHostStripePriceId(body.plan, body.period); // host owns Stripe price ids
const session = await createSubscriptionCheckout(stripe, {
  userId: user.id,
  chapterId: body.chapterId,
  plan: body.plan,
  period: body.period,
  priceId,
  buyer,
  successUrl: `${env.APP_BASE_URL}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
  cancelUrl: `${env.APP_BASE_URL}/billing/cancel`,
});

return Response.json({ id: session.id, url: session.url });
```

For overseas or USD products, the host can skip invoice collection and omit `buyer`.

## 5. Webhook Endpoint

Core rule: verify the raw Stripe payload before parsing or side effects. A verified Stripe event should return HTTP 200 even when Amego is down; failed invoice issuance is recorded and retried.

Plain Workers `fetch` example:

```ts
import {
  D1Store,
  DEFAULT_CLOUD_INVOICE,
  extractTwInvoice,
  fromEnv,
  processStripeInvoiceEvent,
  stripeMinorToMajor,
  verifyStripeSignature,
} from "@zhenheco/stripe-amego";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/webhooks/stripe") {
      return new Response("not found", { status: 404 });
    }

    const { stripe, amego } = fromEnv(env);
    if (!stripe) return Response.json({ error: "stripe_not_configured" }, { status: 503 });

    const rawBody = await request.text();
    const sig = request.headers.get("stripe-signature");
    const valid = await verifyStripeSignature(rawBody, sig, stripe.webhookSecret);
    if (!valid) return Response.json({ error: "invalid_signature" }, { status: 400 });

    const event = JSON.parse(rawBody) as StripeEvent;
    await runHostSideEffects(event, env); // grant credits, activate subscription, etc.

    const store = new D1Store(env.DB);
    const result = await processStripeInvoiceEvent(
      event,
      {
        store,
        amegoConfig: amego,
        mapEvent: (evt) => {
          if (evt.type !== "checkout.session.completed") return null;
          const session = evt.data.object;
          if (String(session.currency).toLowerCase() !== "twd") return null;

          return {
            source: session.metadata.kind === "subscription" ? "subscription" : "credits",
            orderId: session.id,
            amount: stripeMinorToMajor(session.amount_total, session.currency),
            currency: "TWD",
            userId: session.metadata.user_id,
            chapterId: session.metadata.chapter_id,
            stripeSessionId: session.id,
            buyer: extractTwInvoice(session.metadata) ?? DEFAULT_CLOUD_INVOICE,
            creditPoints: Number(session.metadata.credits ?? 0),
            planLabel: session.metadata.plan,
          };
        },
      },
    );

    return Response.json({ received: true, invoiceAction: result?.action ?? "skipped" });
  },
};
```

Hono example:

```ts
app.post("/webhooks/stripe", async (c) => {
  const { stripe, amego } = fromEnv(c.env);
  if (!stripe) return c.json({ error: "stripe_not_configured" }, 503);

  const rawBody = await c.req.text();
  const sig = c.req.header("stripe-signature") ?? null;
  const valid = await verifyStripeSignature(rawBody, sig, stripe.webhookSecret);
  if (!valid) return c.json({ error: "invalid_signature" }, 400);

  const event = JSON.parse(rawBody) as StripeEvent;
  await runHostSideEffects(event, c.env);

  const result = await processStripeInvoiceEvent(event, {
    store: new D1Store(c.env.DB),
    amegoConfig: amego,
    mapEvent: mapStripeEventToInvoiceInput,
  });

  return c.json({ received: true, invoiceAction: result?.action ?? "skipped" }, 200);
});
```

Exact function signatures used:

```ts
verifyStripeSignature(payload, sigHeader, secret, nowSeconds?, toleranceSeconds?)
processStripeInvoiceEvent(event, { store, amegoConfig, mapEvent }, now?)
fulfillInvoice(store, amegoConfig, input, now?)
retryInvoice(store, amegoConfig, row, now?)
```

Use `fulfillInvoice` directly when the host has already mapped the event to `FulfillInvoiceInput`. Use `retryInvoice` in a cron that loads rows from `store.listPendingForRetry(new Date())`. Amego has maintenance windows and transient failures; queue and retry failed rows instead of treating invoice issuance as a single-shot side effect.

## 6. Invoice Form

For TWD paths, collect one of four Taiwan invoice choices:

- Mobile barcode: `carrierType: "MOBILE"`, `carrierId` must match `MOBILE_CARRIER_REGEX`.
- Citizen digital certificate: `carrierType: "CERTIFICATE"`, `carrierId` must match `CERTIFICATE_CARRIER_REGEX`.
- Donation: `carrierType: "DONATE"`, `npoban` must match `DONATION_CODE_REGEX`.
- B2B tax id: `buyerTaxId` must match `TAX_ID_REGEX` and requires `buyerName`.

Validation and mapping:

```ts
import {
  CERTIFICATE_CARRIER_REGEX,
  DONATION_CODE_REGEX,
  MOBILE_CARRIER_REGEX,
  TAX_ID_REGEX,
  carrierTypeEnum,
  invoiceInputSchema,
  toInvoiceBuyer,
} from "@zhenheco/stripe-amego";

const parsed = invoiceInputSchema.parse(formData);
const buyer = toInvoiceBuyer(parsed);
```

The UI vocabulary is `MOBILE`, `CERTIFICATE`, and `DONATE`; `toInvoiceBuyer` maps carrier values to Amego carrier codes.

## 7. Test and Go Live Checklist

Before merging:

- Mock-test checkout creation, webhook signature failure, verified webhook success, duplicate webhook replay, and Amego failure/retry behavior.
- Confirm route reads raw request text before `JSON.parse`.
- Confirm all secrets come from env and configs are dependency-injected.
- Confirm D1 migration applies locally and remotely.
- Confirm host side effects are idempotent and separate from invoice issuance.

Before live:

- Provision an Amego TEST seller account.
- Provision Stripe products/prices and record host-owned price ids.
- Fill Cloudflare secrets with `wrangler secret put`.
- Send a real Stripe webhook and verify HTTP 200.
- Confirm invoice rows move through `pending`, `issued`, or `failed` with retry.
- Confirm Amego `SalesAmount` and `TaxAmount` rounding against real TWD totals.
