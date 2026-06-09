# Agent Integration Guide

This repo is a reusable library + an integration playbook. It is NOT an app. To integrate Stripe or PAYUNi payments plus Amego Taiwan e-invoicing into a target Cloudflare Workers project, follow the playbook in `SKILL.md` step-by-step, adapting paths to the target project's structure.

The package now bundles three pieces for Cloudflare Workers, using `fetch` + Web Crypto and no Node SDK:

- Stripe gateway primitives.
- PAYUNi gateway primitives under `@zhenheco/payment-kit/payuni`.
- Amego Taiwan e-invoice primitives plus D1-backed invoice fulfillment, retry, validation, and migration.

Condensed flow:

1. Confirm prerequisites: Cloudflare Workers, D1 binding, Amego `appKey` + `merchantId`, and at least one gateway. Stripe needs `STRIPE_SECRET_KEY` + `STRIPE_WEBHOOK_SECRET`; PAYUNi needs `PAYUNI_MERCHANT_ID` + `PAYUNI_HASH_KEY` + `PAYUNI_HASH_IV` + `isTest`. TWD paths issue Taiwan invoices; overseas/USD paths usually skip TW invoice.
2. Install from GitHub: `pnpm add github:zhenheco/payment-kit` or equivalent npm/yarn command. `prepare` auto-builds `dist/`.
3. Wire Stripe/Amego env through `fromEnv(env)` into injectable `StripeConfig | null` and `AmegoConfig | null`; build `PayuniConfig` in the host from `PAYUNI_*` env and inject it.
4. Apply the D1 schema from `INVOICES_MIGRATION_SQL`, using `splitSqlStatements` only when executing statements programmatically.
5. For Stripe, add checkout routes with `createCreditCheckout` or `createSubscriptionCheckout`; the host owns product lookup, Stripe price IDs, auth, and redirect URLs.
6. For Stripe, add a webhook route: raw body, `stripe-signature`, `verifyStripeSignature`, `D1Store`, then `processStripeInvoiceEvent` or `fulfillInvoice`; host side effects stay host-owned.
7. For PAYUNi, import from `@zhenheco/payment-kit/payuni`; create one-time requests with `buildTradeParams` + `createEncryptedRequest` and POST/redirect to `getApiUrl(payuni)`.
8. For PAYUNi recurring payments, use `buildPeriodTradeParams`, `encrypt`, `generateHash`, and POST/redirect to `getPeriodApiUrl(payuni)`.
9. For PAYUNi notify/return routes, read `EncryptInfo` + `HashInfo`, verify with `verifyHash`, decrypt with `decrypt`, parse with `parseResult` or use `processResult`, then call `fulfillInvoice` or `issueInvoice` for the Amego step.
10. Add a TWD invoice form using `invoiceInputSchema` and `toInvoiceBuyer`, then test local mocks, D1 migration, Stripe webhook 200 if used, PAYUNi notify 200 if used, retry behavior, and Amego TEST issuance.

Hard rules:

- Secrets via env only. Never hardcode Stripe keys, webhook secrets, PAYUNi hash keys/IVs, Amego keys, merchant IDs, or endpoints with credentials.
- Use dependency injection: inject `StripeConfig | null` and `AmegoConfig | null` from `fromEnv(env)`, and inject host-built `PayuniConfig` for PAYUNi paths.
- The package owns generic payment, invoice, migration, validation, and retry primitives.
- The host app owns business side effects: granting credits, activating subscriptions, selecting products/prices, user auth, customer messaging, and final redirects.
- Stripe path is usually overseas/cards via Stripe; PAYUNi path is usually Taiwan domestic. Both feed the same Amego invoice step for TWD invoices.
- No MCP server, ops CLI, scaffolder binary, publishing, repo creation, or push is part of this integration path.
