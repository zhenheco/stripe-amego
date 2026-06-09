# @zhenheco/payment-kit

Stripe + PAYUNi payments to Amego Taiwan e-invoicing for Cloudflare Workers, using `fetch` + Web Crypto only, with no Node SDK.

Runtime boundary: this package is a reusable library and integration playbook. It is not an app, MCP server, ops CLI, scaffolder binary, publishing flow, or repository creator. Host apps own auth, products, price selection, user messaging, and business side effects such as granting credits or activating subscriptions.

## What's Inside

- Stripe gateway primitives for Checkout Sessions and webhook signature verification.
- PAYUNi gateway primitives under `@zhenheco/payment-kit/payuni`: AES-256-GCM encryption/decryption via Web Crypto, hash generation/verification, one-time trade params, recurring/period trade params, API URL helpers, result parsing, encrypted request creation, and card utilities.
- Amego Taiwan e-invoice primitives for issue, void, allowance, signing, payload building, and MOF verify URLs.
- D1-backed invoice fulfillment, idempotency, status persistence, failure recording, and retry orchestration.
- Invoice input schema for four B2C invoice choices, cloud invoice, mobile barcode, citizen digital certificate, donation, plus B2B tax ID invoices.

## Install

Install from GitHub. The `prepare` script auto-builds `dist/` during install.

```sh
pnpm add github:zhenheco/payment-kit
npm i github:zhenheco/payment-kit
yarn add github:zhenheco/payment-kit
```

```ts
import { fromEnv } from "@zhenheco/payment-kit";
import { createEncryptedRequest } from "@zhenheco/payment-kit/payuni";
```

## Integrate With Claude Code / Codex

Point your coding agent at this repository URL. Claude Code loads `SKILL.md`; Codex reads `AGENTS.md`. The agent can scaffold the chosen gateway, Stripe or PAYUNi, plus Amego e-invoicing into a Cloudflare Workers project, including D1 migration, env wiring, checkout or redirect routes, webhook/notify handling, and invoice fulfillment.

## Config

Stripe and Amego use `fromEnv(env)` to produce injectable configs. Missing secrets return `null`, so hosts can return a fallback response or leave invoices pending instead of crashing.

```ts
import { fromEnv } from "@zhenheco/payment-kit";

const { stripe, amego } = fromEnv(env);
// stripe: StripeConfig | null
// amego: AmegoConfig | null
```

Expected Stripe/Amego env names:

- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `AMEGO_APP_KEY`
- `AMEGO_MERCHANT_ID`
- `AMEGO_ENDPOINT` optional
- `APP_BASE_URL` or `BETTER_AUTH_URL` optional fallback for `stripe.baseUrl`

PAYUNi config is host-injected because PAYUNi does not use `fromEnv` in this package:

```ts
import type { PayuniConfig } from "@zhenheco/payment-kit/payuni";

const payuni: PayuniConfig = {
  merchantId: env.PAYUNI_MERCHANT_ID,
  hashKey: env.PAYUNI_HASH_KEY,
  hashIv: env.PAYUNI_HASH_IV,
  isTest: env.PAYUNI_MODE !== "production",
};
```

Use env or platform secret stores only. Never hardcode Stripe keys, Stripe webhook secrets, PAYUNi hash keys, PAYUNi hash IVs, Amego app keys, merchant IDs, or endpoints with embedded credentials in source, migrations, tests, logs, or docs.

## D1 Migration

The canonical `invoices` table ships as an exported SQL string:

```ts
import { INVOICES_MIGRATION_SQL, splitSqlStatements } from "@zhenheco/payment-kit";

for (const stmt of splitSqlStatements(INVOICES_MIGRATION_SQL)) {
  await env.DB.prepare(stmt).run();
}
```

For Wrangler migrations, write the same string to the host project's migration folder:

```sh
mkdir -p migrations
node --input-type=module -e 'import { INVOICES_MIGRATION_SQL } from "@zhenheco/payment-kit"; import { writeFileSync } from "node:fs"; writeFileSync("migrations/0001_invoices.sql", INVOICES_MIGRATION_SQL + "\n");'
wrangler d1 migrations apply DB
```

Use the host project's actual D1 database name if it is not `DB`.

## Stripe Usage

For Stripe checkout paths, validate the invoice form and pass the buyer snapshot into Checkout metadata:

```ts
import {
  createCreditCheckout,
  createSubscriptionCheckout,
  fromEnv,
  invoiceInputSchema,
  toInvoiceBuyer,
} from "@zhenheco/payment-kit";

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

Webhook handlers must read the raw request body, verify `stripe-signature`, run host side effects idempotently, then call `processStripeInvoiceEvent` or `fulfillInvoice`:

```ts
import {
  D1Store,
  DEFAULT_CLOUD_INVOICE,
  extractTwInvoice,
  fromEnv,
  processStripeInvoiceEvent,
  stripeMinorToMajor,
  verifyStripeSignature,
} from "@zhenheco/payment-kit";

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

Return HTTP 200 after a verified Stripe event even if Amego issuance fails. The library records failed rows and `retryInvoice(store, amegoConfig, row, now?)` can retry them from a cron.

## PAYUNi Usage

Import PAYUNi primitives from the subpath:

```ts
import {
  buildPeriodTradeParams,
  buildTradeParams,
  createEncryptedRequest,
  decrypt,
  encrypt,
  generateHash,
  getApiUrl,
  getPeriodApiUrl,
  parseResult,
  processResult,
  verifyHash,
  type PayuniConfig,
} from "@zhenheco/payment-kit/payuni";
```

For a one-time Taiwan domestic payment, build trade params, encrypt them, then POST or redirect the browser to PAYUNi:

```ts
const payuni: PayuniConfig = {
  merchantId: env.PAYUNI_MERCHANT_ID,
  hashKey: env.PAYUNI_HASH_KEY,
  hashIv: env.PAYUNI_HASH_IV,
  isTest: env.PAYUNI_MODE !== "production",
};

const params = {
  orderId: `ord_${crypto.randomUUID().replaceAll("-", "")}`,
  amount: 1200,
  itemDesc: "Credits 100",
  email: user.email,
  returnUrl: `${env.APP_BASE_URL}/billing/payuni/return`,
  notifyUrl: `${env.APP_BASE_URL}/webhooks/payuni`,
  payerName: user.name,
};

const tradeParams = buildTradeParams(params, payuni);
const encrypted = await createEncryptedRequest(params, payuni);

return Response.json({
  action: "POST",
  url: getApiUrl(payuni),
  fields: {
    MerID: payuni.merchantId,
    Version: String(tradeParams.Version),
    EncryptInfo: encrypted.EncryptInfo,
    HashInfo: encrypted.HashInfo,
  },
});
```

For PAYUNi notify/return handling, verify the hash, decrypt, parse the result, run host side effects, then feed the same Amego invoice fulfillment path:

```ts
import { D1Store, DEFAULT_CLOUD_INVOICE, fulfillInvoice, fromEnv } from "@zhenheco/payment-kit";
import { decrypt, parseResult, processResult, verifyHash } from "@zhenheco/payment-kit/payuni";

const form = await request.formData();
const encryptInfo = String(form.get("EncryptInfo") ?? "");
const hashInfo = String(form.get("HashInfo") ?? "");

if (!(await verifyHash(encryptInfo, hashInfo, payuni.hashKey, payuni.hashIv))) {
  return Response.json({ error: "invalid_signature" }, { status: 400 });
}

const decrypted = await decrypt(encryptInfo, payuni.hashKey, payuni.hashIv);
const result = await parseResult(decrypted);
// Equivalent wrapper when you do not need the decrypted payload:
// const result = await processResult(encryptInfo, hashInfo, payuni);

if (!result.success) return Response.json({ received: true, status: result.status }, { status: 200 });

await runHostSideEffects(result, env);
const { amego } = fromEnv(env);
const invoice = await fulfillInvoice(new D1Store(env.DB), amego, {
  source: "credits",
  orderId: result.orderId ?? crypto.randomUUID(),
  amount: result.amount ?? 0,
  currency: "TWD",
  userId: await resolveUserIdFromOrder(result.orderId),
  buyer: DEFAULT_CLOUD_INVOICE,
  creditPoints: await resolveCreditPointsFromOrder(result.orderId),
});

return Response.json({ received: true, invoiceAction: invoice.action }, { status: 200 });
```

For recurring or period payments, build period trade params and send the encrypted fields to the period API:

```ts
const periodParams = buildPeriodTradeParams(
  {
    orderId: `sub_${crypto.randomUUID().replaceAll("-", "")}`,
    periodParams: {
      periodAmt: 1200,
      prodDesc: "Monthly Pro Plan",
      periodType: "month",
      periodDate: "1",
      periodTimes: 12,
      firstType: "build",
      payerEmail: user.email,
      returnUrl: `${env.APP_BASE_URL}/billing/payuni/period-return`,
      notifyUrl: `${env.APP_BASE_URL}/webhooks/payuni`,
    },
  },
  payuni,
);

const encryptInfo = await encrypt(periodParams, payuni.hashKey, payuni.hashIv);
const hashInfo = await generateHash(encryptInfo, payuni.hashKey, payuni.hashIv);

return Response.json({
  action: "POST",
  url: getPeriodApiUrl(payuni),
  fields: {
    MerID: payuni.merchantId,
    EncryptInfo: encryptInfo,
    HashInfo: hashInfo,
  },
});
```

Stripe is usually the overseas/cards path. PAYUNi is usually the Taiwan domestic path. Both can feed the same Amego invoice step for TWD invoices.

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
} from "@zhenheco/payment-kit";

const parsed = invoiceInputSchema.parse(formData);
const buyer = toInvoiceBuyer(parsed);
```

Supported invoice choices:

- Cloud invoice: omit carrier and B2B fields; `DEFAULT_CLOUD_INVOICE` is available as a fallback buyer snapshot.
- Mobile barcode: `carrierType: "MOBILE"`, `carrierId` matches `MOBILE_CARRIER_REGEX`.
- Citizen digital certificate: `carrierType: "CERTIFICATE"`, `carrierId` matches `CERTIFICATE_CARRIER_REGEX`.
- Donation: `carrierType: "DONATE"`, `npoban` matches `DONATION_CODE_REGEX`.
- B2B tax ID: `buyerTaxId` matches `TAX_ID_REGEX` and requires `buyerName`.

`toInvoiceBuyer` maps UI vocabulary to Amego buyer fields and carrier codes.

## API Surface

Top-level exports from `@zhenheco/payment-kit` include:

- `md5`
- `isAmegoConfigured`, `amegoSign`, `buildInvoicePayload`, `issueInvoice`, `voidInvoice`, `issueAllowance`, `mofVerifyUrl`, `AmegoError`
- `invoiceInputSchema`, `carrierTypeEnum`, `toInvoiceBuyer`, `DEFAULT_CLOUD_INVOICE`, `MOBILE_CARRIER_REGEX`, `CERTIFICATE_CARRIER_REGEX`, `DONATION_CODE_REGEX`, `TAX_ID_REGEX`
- `D1Store`
- `fulfillInvoice`, `retryInvoice`, `processStripeInvoiceEvent`
- `INVOICES_MIGRATION_SQL`, `splitSqlStatements`
- `toStripeForm`, `createCreditCheckout`, `createSubscriptionCheckout`, `verifyStripeSignature`, `extractTwInvoice`, `getChargeId`, `stripeMajorToMinor`, `stripeMinorToMajor`, `STRIPE_ZERO_DECIMAL`
- `fromEnv`, `stripeConfigFromEnv`, `amegoConfigFromEnv`

PAYUNi subpath exports from `@zhenheco/payment-kit/payuni` include:

- `encrypt`, `decrypt`, `generateHash`, `verifyHash`
- `buildTradeParams`, `buildPeriodTradeParams`
- `getApiUrl`, `getPeriodApiUrl`
- `parseResult`, `createEncryptedRequest`, `processResult`
- `PayuniError`
- `generateCardFingerprint`, `extractCardLast4`
- Types: `PayuniConfig`, `PeriodPaymentParams`, `PayuniTradeParams`, `PayuniPeriodTradeParams`, `PayuniResult`

Subpaths `@zhenheco/payment-kit/hono` and `@zhenheco/payment-kit/migration` remain available as before.

## Test and Go Live

Before live traffic:

- Mock-test Stripe checkout creation, invalid signatures, verified webhook success, duplicate webhook replay, and Amego failure/retry behavior.
- Mock-test PAYUNi encryption/decryption, invalid hash rejection, successful notify parsing, failed payment handling, duplicate notify replay, and recurring trade param generation.
- Apply the D1 migration locally and remotely.
- Provision an Amego TEST seller account.
- Provision Stripe products/prices and store host-owned price IDs.
- Provision PAYUNi test credentials and confirm one-time plus recurring sandbox flows.
- Fill Cloudflare secrets with `wrangler secret put` or the host platform's secret store.
- Verify real Stripe and PAYUNi webhook/notify routes return HTTP 200 after valid signatures.
- Confirm Amego `SalesAmount` and `TaxAmount` rounding against real TWD totals.

## Support

Need help opening a US company or applying for Stripe? Contact **service@zhenheai.com**.

## License

MIT

---

# @zhenheco/payment-kit

Stripe + PAYUNi 收款串接 Amego 台灣電子發票，專為 Cloudflare Workers 設計，只使用 `fetch` + Web Crypto，不使用 Node SDK。

執行邊界：這個套件是可重用 library 與整合 playbook，不是 app、MCP server、ops CLI、scaffolder、發布流程或 repo 建立器。Host app 自己負責登入權限、商品、價格選擇、使用者訊息，以及加點數、啟用訂閱等商業 side effects。

## 內含功能

- Stripe gateway primitives：Checkout Sessions 與 webhook 簽章驗證。
- PAYUNi gateway primitives，位於 `@zhenheco/payment-kit/payuni`：透過 Web Crypto 執行 AES-256-GCM 加解密、Hash 產生與驗證、一次性交易參數、定期定額參數、API URL helper、結果解析、加密請求建立與卡片工具。
- Amego 台灣電子發票 primitives：開立、作廢、折讓、簽章、payload 建立與財政部查詢 URL。
- D1-backed 發票 fulfillment、冪等、狀態保存、失敗記錄與 retry orchestration。
- 發票輸入 schema：四種 B2C 發票選擇，雲端發票、手機條碼、自然人憑證、捐贈，加上 B2B 統編發票。

## 安裝

從 GitHub 安裝。`prepare` script 會在安裝時自動 build `dist/`。

```sh
pnpm add github:zhenheco/payment-kit
npm i github:zhenheco/payment-kit
yarn add github:zhenheco/payment-kit
```

```ts
import { fromEnv } from "@zhenheco/payment-kit";
import { createEncryptedRequest } from "@zhenheco/payment-kit/payuni";
```

## 與 Claude Code / Codex 整合

把這個 repo URL 交給 coding agent。Claude Code 會讀取 `SKILL.md`；Codex 會讀取 `AGENTS.md`。Agent 可以依照你選擇的 gateway，Stripe 或 PAYUNi，把 Amego 電子發票整合進 Cloudflare Workers 專案，包含 D1 migration、env wiring、checkout 或 redirect routes、webhook/notify handling 與 invoice fulfillment。

## 設定

Stripe 與 Amego 透過 `fromEnv(env)` 轉成可注入的 config。缺少 secrets 時會回傳 `null`，讓 host 可以回 fallback response，或讓發票保持 pending，而不是讓系統直接 crash。

```ts
import { fromEnv } from "@zhenheco/payment-kit";

const { stripe, amego } = fromEnv(env);
// stripe: StripeConfig | null
// amego: AmegoConfig | null
```

Stripe/Amego 預期 env 名稱：

- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `AMEGO_APP_KEY`
- `AMEGO_MERCHANT_ID`
- `AMEGO_ENDPOINT` optional
- `APP_BASE_URL` 或 `BETTER_AUTH_URL` 可作為 `stripe.baseUrl` fallback

PAYUNi config 由 host 注入，因為此套件不透過 `fromEnv` 讀取 PAYUNi：

```ts
import type { PayuniConfig } from "@zhenheco/payment-kit/payuni";

const payuni: PayuniConfig = {
  merchantId: env.PAYUNI_MERCHANT_ID,
  hashKey: env.PAYUNI_HASH_KEY,
  hashIv: env.PAYUNI_HASH_IV,
  isTest: env.PAYUNI_MODE !== "production",
};
```

Secrets 只能來自 env 或平台 Secret Store。不要把 Stripe key、Stripe webhook secret、PAYUNi hash key、PAYUNi hash IV、Amego app key、merchant ID，或帶有 credential 的 endpoint 硬寫在 source、migration、test、log 或文件中。

## D1 Migration

標準 `invoices` table 以 SQL string 形式 export：

```ts
import { INVOICES_MIGRATION_SQL, splitSqlStatements } from "@zhenheco/payment-kit";

for (const stmt of splitSqlStatements(INVOICES_MIGRATION_SQL)) {
  await env.DB.prepare(stmt).run();
}
```

使用 Wrangler migration 時，把同一段 SQL 寫到 host 專案的 migration folder：

```sh
mkdir -p migrations
node --input-type=module -e 'import { INVOICES_MIGRATION_SQL } from "@zhenheco/payment-kit"; import { writeFileSync } from "node:fs"; writeFileSync("migrations/0001_invoices.sql", INVOICES_MIGRATION_SQL + "\n");'
wrangler d1 migrations apply DB
```

如果 host 專案的 D1 database 名稱不是 `DB`，請改用實際名稱。

## Stripe 使用方式

Stripe checkout 路徑需要驗證發票表單，並把 buyer snapshot 放進 Checkout metadata：

```ts
import {
  createCreditCheckout,
  createSubscriptionCheckout,
  fromEnv,
  invoiceInputSchema,
  toInvoiceBuyer,
} from "@zhenheco/payment-kit";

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

Webhook handler 必須先讀 raw request body、驗證 `stripe-signature`、冪等執行 host side effects，然後呼叫 `processStripeInvoiceEvent` 或 `fulfillInvoice`：

```ts
import {
  D1Store,
  DEFAULT_CLOUD_INVOICE,
  extractTwInvoice,
  fromEnv,
  processStripeInvoiceEvent,
  stripeMinorToMajor,
  verifyStripeSignature,
} from "@zhenheco/payment-kit";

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

Stripe event 驗證成功後，即使 Amego 開立失敗也應回 HTTP 200。套件會記錄 failed rows，cron 可以用 `retryInvoice(store, amegoConfig, row, now?)` 重試。

## PAYUNi 使用方式

PAYUNi primitives 從 subpath 匯入：

```ts
import {
  buildPeriodTradeParams,
  buildTradeParams,
  createEncryptedRequest,
  decrypt,
  encrypt,
  generateHash,
  getApiUrl,
  getPeriodApiUrl,
  parseResult,
  processResult,
  verifyHash,
  type PayuniConfig,
} from "@zhenheco/payment-kit/payuni";
```

台灣境內一次性付款：建立交易參數、加密，然後將瀏覽器 POST 或 redirect 到 PAYUNi：

```ts
const payuni: PayuniConfig = {
  merchantId: env.PAYUNI_MERCHANT_ID,
  hashKey: env.PAYUNI_HASH_KEY,
  hashIv: env.PAYUNI_HASH_IV,
  isTest: env.PAYUNI_MODE !== "production",
};

const params = {
  orderId: `ord_${crypto.randomUUID().replaceAll("-", "")}`,
  amount: 1200,
  itemDesc: "Credits 100",
  email: user.email,
  returnUrl: `${env.APP_BASE_URL}/billing/payuni/return`,
  notifyUrl: `${env.APP_BASE_URL}/webhooks/payuni`,
  payerName: user.name,
};

const tradeParams = buildTradeParams(params, payuni);
const encrypted = await createEncryptedRequest(params, payuni);

return Response.json({
  action: "POST",
  url: getApiUrl(payuni),
  fields: {
    MerID: payuni.merchantId,
    Version: String(tradeParams.Version),
    EncryptInfo: encrypted.EncryptInfo,
    HashInfo: encrypted.HashInfo,
  },
});
```

PAYUNi notify/return handler：驗證 hash、解密、解析結果、執行 host side effects，然後走同一條 Amego invoice fulfillment：

```ts
import { D1Store, DEFAULT_CLOUD_INVOICE, fulfillInvoice, fromEnv } from "@zhenheco/payment-kit";
import { decrypt, parseResult, processResult, verifyHash } from "@zhenheco/payment-kit/payuni";

const form = await request.formData();
const encryptInfo = String(form.get("EncryptInfo") ?? "");
const hashInfo = String(form.get("HashInfo") ?? "");

if (!(await verifyHash(encryptInfo, hashInfo, payuni.hashKey, payuni.hashIv))) {
  return Response.json({ error: "invalid_signature" }, { status: 400 });
}

const decrypted = await decrypt(encryptInfo, payuni.hashKey, payuni.hashIv);
const result = await parseResult(decrypted);
// 不需要 decrypted payload 時，也可以直接使用 wrapper：
// const result = await processResult(encryptInfo, hashInfo, payuni);

if (!result.success) return Response.json({ received: true, status: result.status }, { status: 200 });

await runHostSideEffects(result, env);
const { amego } = fromEnv(env);
const invoice = await fulfillInvoice(new D1Store(env.DB), amego, {
  source: "credits",
  orderId: result.orderId ?? crypto.randomUUID(),
  amount: result.amount ?? 0,
  currency: "TWD",
  userId: await resolveUserIdFromOrder(result.orderId),
  buyer: DEFAULT_CLOUD_INVOICE,
  creditPoints: await resolveCreditPointsFromOrder(result.orderId),
});

return Response.json({ received: true, invoiceAction: invoice.action }, { status: 200 });
```

定期定額或週期性付款：建立 period trade params，將加密欄位送到 period API：

```ts
const periodParams = buildPeriodTradeParams(
  {
    orderId: `sub_${crypto.randomUUID().replaceAll("-", "")}`,
    periodParams: {
      periodAmt: 1200,
      prodDesc: "Monthly Pro Plan",
      periodType: "month",
      periodDate: "1",
      periodTimes: 12,
      firstType: "build",
      payerEmail: user.email,
      returnUrl: `${env.APP_BASE_URL}/billing/payuni/period-return`,
      notifyUrl: `${env.APP_BASE_URL}/webhooks/payuni`,
    },
  },
  payuni,
);

const encryptInfo = await encrypt(periodParams, payuni.hashKey, payuni.hashIv);
const hashInfo = await generateHash(encryptInfo, payuni.hashKey, payuni.hashIv);

return Response.json({
  action: "POST",
  url: getPeriodApiUrl(payuni),
  fields: {
    MerID: payuni.merchantId,
    EncryptInfo: encryptInfo,
    HashInfo: hashInfo,
  },
});
```

Stripe 通常適合海外或卡片路徑；PAYUNi 通常適合台灣境內付款。兩者在 TWD 發票情境下都可以接到同一個 Amego invoice step。

## 發票表單

TWD payment path 應收集一種發票選擇，並用 exported schema 驗證：

```ts
import {
  CERTIFICATE_CARRIER_REGEX,
  DONATION_CODE_REGEX,
  MOBILE_CARRIER_REGEX,
  TAX_ID_REGEX,
  carrierTypeEnum,
  invoiceInputSchema,
  toInvoiceBuyer,
} from "@zhenheco/payment-kit";

const parsed = invoiceInputSchema.parse(formData);
const buyer = toInvoiceBuyer(parsed);
```

支援的發票選擇：

- 雲端發票：不填 carrier 與 B2B 欄位；`DEFAULT_CLOUD_INVOICE` 可作為 fallback buyer snapshot。
- 手機條碼：`carrierType: "MOBILE"`，`carrierId` 需符合 `MOBILE_CARRIER_REGEX`。
- 自然人憑證：`carrierType: "CERTIFICATE"`，`carrierId` 需符合 `CERTIFICATE_CARRIER_REGEX`。
- 捐贈：`carrierType: "DONATE"`，`npoban` 需符合 `DONATION_CODE_REGEX`。
- B2B 統編：`buyerTaxId` 需符合 `TAX_ID_REGEX`，且必須提供 `buyerName`。

`toInvoiceBuyer` 會把 UI vocabulary 轉成 Amego buyer fields 與 carrier codes。

## API Surface

`@zhenheco/payment-kit` top-level exports 包含：

- `md5`
- `isAmegoConfigured`, `amegoSign`, `buildInvoicePayload`, `issueInvoice`, `voidInvoice`, `issueAllowance`, `mofVerifyUrl`, `AmegoError`
- `invoiceInputSchema`, `carrierTypeEnum`, `toInvoiceBuyer`, `DEFAULT_CLOUD_INVOICE`, `MOBILE_CARRIER_REGEX`, `CERTIFICATE_CARRIER_REGEX`, `DONATION_CODE_REGEX`, `TAX_ID_REGEX`
- `D1Store`
- `fulfillInvoice`, `retryInvoice`, `processStripeInvoiceEvent`
- `INVOICES_MIGRATION_SQL`, `splitSqlStatements`
- `toStripeForm`, `createCreditCheckout`, `createSubscriptionCheckout`, `verifyStripeSignature`, `extractTwInvoice`, `getChargeId`, `stripeMajorToMinor`, `stripeMinorToMajor`, `STRIPE_ZERO_DECIMAL`
- `fromEnv`, `stripeConfigFromEnv`, `amegoConfigFromEnv`

`@zhenheco/payment-kit/payuni` subpath exports 包含：

- `encrypt`, `decrypt`, `generateHash`, `verifyHash`
- `buildTradeParams`, `buildPeriodTradeParams`
- `getApiUrl`, `getPeriodApiUrl`
- `parseResult`, `createEncryptedRequest`, `processResult`
- `PayuniError`
- `generateCardFingerprint`, `extractCardLast4`
- Types: `PayuniConfig`, `PeriodPaymentParams`, `PayuniTradeParams`, `PayuniPeriodTradeParams`, `PayuniResult`

`@zhenheco/payment-kit/hono` 與 `@zhenheco/payment-kit/migration` subpaths 維持可用。

## 測試與上線前檢查

上線前：

- Mock-test Stripe checkout creation、invalid signatures、verified webhook success、duplicate webhook replay、Amego failure/retry behavior。
- Mock-test PAYUNi 加解密、invalid hash rejection、successful notify parsing、failed payment handling、duplicate notify replay、recurring trade param generation。
- 在 local 與 remote apply D1 migration。
- 建立 Amego TEST seller account。
- 建立 Stripe products/prices，並保存 host-owned price IDs。
- 建立 PAYUNi test credentials，確認一次性付款與定期定額 sandbox flows。
- 用 `wrangler secret put` 或 host platform secret store 填入 Cloudflare secrets。
- 確認真實 Stripe 與 PAYUNi webhook/notify routes 在 valid signatures 後回 HTTP 200。
- 用真實 TWD totals 確認 Amego `SalesAmount` 與 `TaxAmount` rounding。

## Support

開美國公司或申請 Stripe 有任何問題，歡迎聯絡 **service@zhenheai.com**。

## License

MIT
