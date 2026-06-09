# @zhenheco/stripe-amego

Reusable **Stripe + self-hosted Amego** invoicing for Cloudflare Workers (payment "Path B": Stripe collects payment -> you issue the Taiwan e-invoice via Amego yourself).

Runtime: `fetch` + Web Crypto only. No Node Stripe SDK, MCP server, ops CLI, or scaffolder binary. The package owns the **generic** invoice, Amego, Stripe, D1, validation, and retry primitives. Your app keeps its own webhook business side effects, such as granting credits or activating subscriptions, and composes them around `fulfillInvoice` or `processStripeInvoiceEvent`.

## Integrate with Claude Code / Codex

Point your AI coding agent at this repo by giving it the URL. Claude Code loads `SKILL.md`; Codex reads `AGENTS.md`. The agent then scaffolds the webhook route, D1 migration, env, checkout, and fulfillment into your Cloudflare Workers project.

## Install

Install from the GitHub repo link. The `prepare` script auto-builds `dist/` on install, so `dist` does not need to be committed.

```sh
pnpm add github:zhenheco/stripe-amego
npm i github:zhenheco/stripe-amego
yarn add github:zhenheco/stripe-amego
```

Import from the package name:

```ts
import { fromEnv } from "@zhenheco/stripe-amego";
```

## Config (`fromEnv`)

Map your `STRIPE_*` / `AMEGO_*` env into injectable configs. Missing secrets return `null`, so checkout can return a host-defined fallback and fulfillment can leave invoices pending instead of throwing on missing config.

```ts
import { fromEnv } from "@zhenheco/stripe-amego";

const { stripe, amego } = fromEnv(env);
// stripe: StripeConfig | null   { secretKey, webhookSecret, priceIds?, baseUrl? }
// amego:  AmegoConfig  | null   { merchantId, appKey, endpoint }
```

Expected env names:

- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `AMEGO_APP_KEY`
- `AMEGO_MERCHANT_ID`
- `AMEGO_ENDPOINT` optional
- `APP_BASE_URL` or `BETTER_AUTH_URL` optional fallback for `stripe.baseUrl`

Secrets must come from env only. Do not hardcode keys in source, migrations, tests, logs, or docs.

## Apply the Migration

The canonical `invoices` table ships as an exported string:

```ts
import { INVOICES_MIGRATION_SQL, splitSqlStatements } from "@zhenheco/stripe-amego";

for (const stmt of splitSqlStatements(INVOICES_MIGRATION_SQL)) {
  await env.DB.prepare(stmt).run();
}
```

For Wrangler migrations, write the same string to a migration file in the host project:

```sh
mkdir -p migrations
node --input-type=module -e 'import { INVOICES_MIGRATION_SQL } from "@zhenheco/stripe-amego"; import { writeFileSync } from "node:fs"; writeFileSync("migrations/0001_invoices.sql", INVOICES_MIGRATION_SQL + "\n");'
wrangler d1 migrations apply DB
```

Use the host project's actual D1 database name if it is not `DB`.

## Build Checkout

For TWD paths, validate the invoice form and serialize the buyer snapshot into Stripe metadata:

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

const creditSession = await createCreditCheckout(stripe, {
  userId: user.id,
  pack: "p100",
  credits: 100,
  amount: 1200,
  currency: "twd",
  buyer,
  successUrl: `${env.APP_BASE_URL}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
  cancelUrl: `${env.APP_BASE_URL}/billing/cancel`,
  productName: "Credits 100",
});

const subscriptionSession = await createSubscriptionCheckout(stripe, {
  userId: user.id,
  chapterId,
  plan: "pro",
  period: "monthly",
  priceId: resolveHostStripePriceId("pro", "monthly"),
  buyer,
  successUrl: `${env.APP_BASE_URL}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
  cancelUrl: `${env.APP_BASE_URL}/billing/cancel`,
});
```

The host owns auth, product selection, Stripe price ids, success/cancel URLs, and the final redirect to `session.url`.

## Verify and Process Webhooks

Read the raw body before parsing, verify `stripe-signature`, run host business side effects idempotently, then call the invoice primitive with a `D1Store`.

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

const { stripe, amego } = fromEnv(env);
if (!stripe) return Response.json({ error: "stripe_not_configured" }, { status: 503 });

const rawBody = await request.text();
const sig = request.headers.get("stripe-signature");
const valid = await verifyStripeSignature(rawBody, sig, stripe.webhookSecret);
if (!valid) return Response.json({ error: "invalid_signature" }, { status: 400 });

const event = JSON.parse(rawBody) as StripeEvent;
await runHostSideEffects(event, env);

const result = await processStripeInvoiceEvent(event, {
  store: new D1Store(env.DB),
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
});

return Response.json({ received: true, invoiceAction: result?.action ?? "skipped" }, { status: 200 });
```

`processStripeInvoiceEvent` maps a verified Stripe event to `FulfillInvoiceInput | null` and delegates to `fulfillInvoice`. Use `fulfillInvoice(store, amegoConfig, input, now?)` directly when your webhook has already mapped the event.

On a verified event, return HTTP 200 even if Amego issuance fails. The library records `failed` rows and `retryInvoice(store, amegoConfig, row, now?)` can retry them from a cron. Amego maintenance windows and transient network failures should be handled with queue/retry, not single-shot webhook logic.

## Invoice Form

For TWD payment paths, collect one invoice choice and validate it with the exported schema:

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

Supported choices:

- Mobile barcode: `carrierType: "MOBILE"`, `carrierId` matches `MOBILE_CARRIER_REGEX`.
- Citizen digital certificate: `carrierType: "CERTIFICATE"`, `carrierId` matches `CERTIFICATE_CARRIER_REGEX`.
- Donation: `carrierType: "DONATE"`, `npoban` matches `DONATION_CODE_REGEX`.
- B2B tax id: `buyerTaxId` matches `TAX_ID_REGEX` and requires `buyerName`.

`toInvoiceBuyer` maps the UI vocabulary to Amego buyer fields and carrier codes.

## Retry Failed Invoices

```ts
import { retryInvoice } from "@zhenheco/stripe-amego";

const due = await store.listPendingForRetry(new Date());
for (const row of due) {
  await retryInvoice(store, amego, row);
}
```

`D1Store` implements the `InvoiceStore` interface. You can use another database by implementing `InvoiceStore`.

## API Surface

Public exports from `src/index.ts`:

- `md5`
- `isAmegoConfigured`, `amegoSign`, `buildInvoicePayload`, `issueInvoice`, `voidInvoice`, `issueAllowance`, `mofVerifyUrl`, `AmegoError`
- `invoiceInputSchema`, `carrierTypeEnum`, `toInvoiceBuyer`, `DEFAULT_CLOUD_INVOICE`, `MOBILE_CARRIER_REGEX`, `CERTIFICATE_CARRIER_REGEX`, `DONATION_CODE_REGEX`, `TAX_ID_REGEX`
- `D1Store`
- `fulfillInvoice`, `retryInvoice`, `processStripeInvoiceEvent`
- `INVOICES_MIGRATION_SQL`, `splitSqlStatements`
- `toStripeForm`, `createCreditCheckout`, `createSubscriptionCheckout`, `verifyStripeSignature`, `extractTwInvoice`, `getChargeId`, `stripeMajorToMinor`, `stripeMinorToMajor`, `STRIPE_ZERO_DECIMAL`
- `fromEnv`, `stripeConfigFromEnv`, `amegoConfigFromEnv`

Types include `AmegoConfig`, `AmegoBuyer`, `AmegoProductItem`, `AmegoInvoicePayload`, `InvoiceInput`, `CarrierTypeInput`, `SchemaInvoiceBuyer`, `InvoiceStore`, `InvoiceRow`, `PendingInvoiceInput`, `InvoiceSource`, `InvoiceStatus`, `InvoiceBuyer`, `AmegoIssueResult`, `StripeRef`, `FulfillInvoiceInput`, `FulfillResult`, `FulfillAction`, `StripeConfig`, `StripeCheckoutSession`, `PaymentConfig`, and `PaymentEnv`.

## Test and Go Live

Before live traffic:

- Mock-test checkout creation, invalid signatures, verified webhook success, duplicate webhook replay, and Amego failure/retry behavior.
- Apply the D1 migration locally and remotely.
- Provision an Amego TEST seller account.
- Provision Stripe products/prices and store the host-owned price ids.
- Fill Cloudflare secrets with `wrangler secret put`.
- Verify a real Stripe webhook returns HTTP 200.
- Confirm Amego `SalesAmount` and `TaxAmount` rounding against real TWD totals.

## Support

Need help opening a US company or applying for Stripe? Contact **service@zhenheai.com**.

開美國公司或申請 Stripe 有任何問題，歡迎聯絡 **service@zhenheai.com**。

License: MIT
