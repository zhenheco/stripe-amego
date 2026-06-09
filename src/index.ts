// @zhenheco/stripe-amego — reusable Stripe + self-hosted Amego invoicing for CF Workers.
//
// The package owns the GENERIC invoice + Amego + Stripe-primitives. Hosts keep their own
// project-specific webhook side effects (granting credits, activating subscriptions) and
// compose them around fulfillInvoice + the Stripe client + the invoice schema.

// ── MD5 (pure-JS, UTF-8 byte-exact; Amego sign primitive) ───────────────────
export { md5 } from "./md5";

// ── Amego client + types + errors ───────────────────────────────────────────
export {
  isAmegoConfigured,
  amegoSign,
  buildInvoicePayload,
  issueInvoice,
  voidInvoice,
  issueAllowance,
  mofVerifyUrl,
} from "./amego/client";
export { AmegoError } from "./amego/errors";
export type {
  AmegoConfig,
  AmegoBuyer,
  AmegoProductItem,
  AmegoInvoicePayload,
} from "./amego/types";

// ── Invoice schema (zod) + buyer mapping ────────────────────────────────────
export {
  invoiceInputSchema,
  carrierTypeEnum,
  toInvoiceBuyer,
  DEFAULT_CLOUD_INVOICE,
  MOBILE_CARRIER_REGEX,
  CERTIFICATE_CARRIER_REGEX,
  DONATION_CODE_REGEX,
  TAX_ID_REGEX,
} from "./invoice/schema";
export type {
  InvoiceInput,
  CarrierTypeInput,
  InvoiceBuyer as SchemaInvoiceBuyer,
} from "./invoice/schema";

// ── Invoice store (interface) + D1 default implementation ───────────────────
export type {
  InvoiceStore,
  InvoiceRow,
  PendingInvoiceInput,
  InvoiceSource,
  InvoiceStatus,
  InvoiceBuyer,
  AmegoIssueResult,
  StripeRef,
} from "./invoice/store";
export { D1Store } from "./invoice/d1-store";

// ── Invoice fulfillment orchestration (webhook + retry) ─────────────────────
export {
  fulfillInvoice,
  retryInvoice,
  processStripeInvoiceEvent,
} from "./invoice/fulfillment";
export type {
  FulfillInvoiceInput,
  FulfillResult,
  FulfillAction,
} from "./invoice/fulfillment";

// ── Invoice migration (canonical schema string) ─────────────────────────────
export { INVOICES_MIGRATION_SQL, splitSqlStatements } from "./invoice/migration";

// ── Stripe client (checkout + webhook primitives) ───────────────────────────
export {
  toStripeForm,
  createCreditCheckout,
  createSubscriptionCheckout,
  verifyStripeSignature,
  extractTwInvoice,
  getChargeId,
  stripeMajorToMinor,
  stripeMinorToMajor,
  STRIPE_ZERO_DECIMAL,
} from "./stripe/client";
export type { StripeConfig, StripeCheckoutSession } from "./stripe/client";

// ── Unified payment config (env -> injectable configs) ──────────────────────
export {
  fromEnv,
  stripeConfigFromEnv,
  amegoConfigFromEnv,
} from "./config";
export type { PaymentConfig, PaymentEnv } from "./config";
