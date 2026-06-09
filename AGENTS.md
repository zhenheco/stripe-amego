# Agent Integration Guide

This repo is a reusable library + an integration playbook. It is NOT an app. To integrate Stripe+Amego payment into a target Cloudflare Workers project, follow the playbook in `SKILL.md` step-by-step, adapting paths to the target project's structure.

Condensed flow:

1. Confirm prerequisites: Cloudflare Workers, D1 binding, Stripe secret + webhook secret, and Amego `appKey` + `merchantId`. TWD paths issue Taiwan invoices; overseas/USD paths usually skip TW invoice.
2. Install from GitHub: `pnpm add github:zhenheco/stripe-amego` or equivalent npm/yarn command. `prepare` auto-builds `dist/`.
3. Wire env through `fromEnv(env)` into injectable `StripeConfig | null` and `AmegoConfig | null`; see `SKILL.md` and `README.md`.
4. Apply the D1 schema from `INVOICES_MIGRATION_SQL`, using `splitSqlStatements` only when executing statements programmatically.
5. Add checkout routes with `createCreditCheckout` or `createSubscriptionCheckout`; the host owns product lookup, Stripe price ids, auth, and redirect URLs.
6. Add a Stripe webhook route: raw body, `stripe-signature`, `verifyStripeSignature`, `D1Store`, then `processStripeInvoiceEvent` or `fulfillInvoice`; host side effects stay host-owned.
7. Add a TWD invoice form using `invoiceInputSchema` and `toInvoiceBuyer`, then test local mocks, D1 migration, real webhook 200, retry behavior, and Amego TEST issuance.

Hard rules:

- Secrets via env only. Never hardcode Stripe keys, webhook secrets, Amego keys, merchant ids, or endpoints with credentials.
- Use dependency injection: inject `StripeConfig` and `AmegoConfig | null` from `fromEnv(env)`.
- The package owns generic payment, invoice, migration, validation, and retry primitives.
- The host app owns business side effects: granting credits, activating subscriptions, selecting products/prices, user auth, and customer messaging.
- No MCP server, ops CLI, scaffolder binary, publishing, repo creation, or push is part of this integration path.
