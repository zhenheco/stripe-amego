// D1 實作 InvoiceStore（路徑 B：Stripe 收款 → 自接 Amego）。
// SQL 與狀態機邏輯逐字沿用原 guest-api lib/invoices.ts；行為不變。

import type { D1Database } from "@cloudflare/workers-types";
import { mofVerifyUrl } from "../amego/client";
import type {
  AmegoIssueResult,
  InvoiceRow,
  InvoiceStore,
  PendingInvoiceInput,
  StripeRef,
} from "./store";

/** SQLite datetime('now') 相容格式：'YYYY-MM-DD HH:MM:SS'（UTC、無毫秒），可字串比較排序。 */
function toSqlDatetime(date: Date): string {
  return date.toISOString().replace("T", " ").slice(0, 19);
}

/** 預設發票持久層：D1 `invoices` 表上的狀態機。 */
export class D1Store implements InvoiceStore {
  constructor(private readonly db: D1Database) {}

  /** 整列查詢的共用 SELECT（讀回 immutable 新物件）。 */
  private async getById(id: string): Promise<InvoiceRow> {
    const row = await this.db
      .prepare("SELECT * FROM invoices WHERE id = ?1")
      .bind(id)
      .first<InvoiceRow>();
    if (!row) throw new Error(`invoice not found: ${id}`);
    return row;
  }

  /** 依任一冪等鍵查既有列（順序：session → invoice → charge → order）。 */
  private async findExisting(input: PendingInvoiceInput): Promise<InvoiceRow | null> {
    const refMatch = await this.findByStripeRef({
      sessionId: input.stripeSessionId ?? undefined,
      invoiceId: input.stripeInvoiceId ?? undefined,
      chargeId: input.stripeChargeId ?? undefined,
      paymentIntentId: input.stripePaymentIntentId ?? undefined,
    });
    if (refMatch) return refMatch;

    return this.db
      .prepare("SELECT * FROM invoices WHERE order_id = ?1")
      .bind(input.orderId)
      .first<InvoiceRow>();
  }

  async createPendingInvoice(
    input: PendingInvoiceInput,
    now: Date = new Date(),
  ): Promise<{ row: InvoiceRow; created: boolean }> {
    const existing = await this.findExisting(input);
    if (existing) return { row: existing, created: false };

    const id = crypto.randomUUID();
    const ts = toSqlDatetime(now);
    await this.db
      .prepare(
        `INSERT INTO invoices (
        id, source, user_id, chapter_id, subscription_id, order_id,
        stripe_session_id, stripe_invoice_id, stripe_charge_id, stripe_payment_intent_id,
        amount, currency, invoice_type,
        buyer_name, buyer_tax_id, buyer_email, carrier_type, carrier_id, npoban,
        status, created_at, updated_at
      ) VALUES (
        ?1, ?2, ?3, ?4, ?5, ?6,
        ?7, ?8, ?9, ?10,
        ?11, ?12, ?13,
        ?14, ?15, ?16, ?17, ?18, ?19,
        'pending', ?20, ?20
      )`,
      )
      .bind(
        id,
        input.source,
        input.userId ?? null,
        input.chapterId ?? null,
        input.subscriptionId ?? null,
        input.orderId,
        input.stripeSessionId ?? null,
        input.stripeInvoiceId ?? null,
        input.stripeChargeId ?? null,
        input.stripePaymentIntentId ?? null,
        Math.round(input.amount),
        input.currency ?? "TWD",
        input.buyer.invoice_type,
        input.buyer.buyer_name ?? null,
        input.buyer.buyer_tax_id ?? null,
        input.buyer.buyer_email ?? null,
        input.buyer.carrier_type ?? null,
        input.buyer.carrier_id ?? null,
        input.buyer.npoban ?? null,
        ts,
      )
      .run();

    return { row: await this.getById(id), created: true };
  }

  async markIssued(
    invoiceId: string,
    result: AmegoIssueResult,
    now: Date = new Date(),
  ): Promise<InvoiceRow> {
    const ts = toSqlDatetime(now);
    const verifyUrl = mofVerifyUrl(result.invoiceNumber, result.randomNumber);
    await this.db
      .prepare(
        `UPDATE invoices SET
        status = 'issued',
        amego_invoice_number = ?2,
        amego_random_code = ?3,
        amego_invoice_date = ?4,
        amego_response_json = ?5,
        mof_verify_url = ?6,
        issued_at = ?7,
        next_retry_at = NULL,
        updated_at = ?7
      WHERE id = ?1 AND status IN ('pending', 'failed')`,
      )
      .bind(
        invoiceId,
        result.invoiceNumber,
        result.randomNumber,
        result.invoiceDate,
        result.rawJson,
        verifyUrl,
        ts,
      )
      .run();
    return this.getById(invoiceId);
  }

  async markFailed(
    invoiceId: string,
    error: string,
    rawJson: string | null,
    now: Date = new Date(),
  ): Promise<InvoiceRow> {
    const current = await this.getById(invoiceId);
    const retryCount = current.retry_count + 1;
    const nextRetryAt =
      retryCount < current.max_retries
        ? toSqlDatetime(new Date(now.getTime() + 2 ** retryCount * 60_000))
        : null;
    await this.db
      .prepare(
        `UPDATE invoices SET
        status = 'failed',
        retry_count = ?2,
        last_error = ?3,
        amego_response_json = COALESCE(?4, amego_response_json),
        next_retry_at = ?5,
        updated_at = ?6
      WHERE id = ?1`,
      )
      .bind(invoiceId, retryCount, error, rawJson, nextRetryAt, toSqlDatetime(now))
      .run();
    return this.getById(invoiceId);
  }

  async markVoided(
    invoiceId: string,
    rawJson: string,
    now: Date = new Date(),
  ): Promise<InvoiceRow> {
    await this.db
      .prepare(
        `UPDATE invoices SET
        status = 'voided',
        amego_response_json = ?2,
        updated_at = ?3
      WHERE id = ?1 AND status = 'issued'`,
      )
      .bind(invoiceId, rawJson, toSqlDatetime(now))
      .run();
    return this.getById(invoiceId);
  }

  async markAllowance(
    invoiceId: string,
    allowanceNumber: string,
    rawJson: string,
    now: Date = new Date(),
  ): Promise<InvoiceRow> {
    await this.db
      .prepare(
        `UPDATE invoices SET
        status = 'allowance',
        allowance_number = ?2,
        amego_response_json = ?3,
        updated_at = ?4
      WHERE id = ?1 AND status = 'issued'`,
      )
      .bind(invoiceId, allowanceNumber, rawJson, toSqlDatetime(now))
      .run();
    return this.getById(invoiceId);
  }

  async listPendingForRetry(now: Date = new Date(), limit = 20): Promise<InvoiceRow[]> {
    const result = await this.db
      .prepare(
        `SELECT * FROM invoices
       WHERE status = 'failed'
         AND next_retry_at IS NOT NULL
         AND next_retry_at <= ?1
         AND retry_count < max_retries
       ORDER BY next_retry_at ASC
       LIMIT ?2`,
      )
      .bind(toSqlDatetime(now), limit)
      .all<InvoiceRow>();
    return result.results ?? [];
  }

  async findByStripeRef(ref: StripeRef): Promise<InvoiceRow | null> {
    if (ref.sessionId) {
      const row = await this.db
        .prepare("SELECT * FROM invoices WHERE stripe_session_id = ?1")
        .bind(ref.sessionId)
        .first<InvoiceRow>();
      if (row) return row;
    }
    if (ref.invoiceId) {
      const row = await this.db
        .prepare("SELECT * FROM invoices WHERE stripe_invoice_id = ?1")
        .bind(ref.invoiceId)
        .first<InvoiceRow>();
      if (row) return row;
    }
    if (ref.chargeId) {
      const row = await this.db
        .prepare("SELECT * FROM invoices WHERE stripe_charge_id = ?1")
        .bind(ref.chargeId)
        .first<InvoiceRow>();
      if (row) return row;
    }
    if (ref.paymentIntentId) {
      const row = await this.db
        .prepare("SELECT * FROM invoices WHERE stripe_payment_intent_id = ?1")
        .bind(ref.paymentIntentId)
        .first<InvoiceRow>();
      if (row) return row;
    }
    return null;
  }
}
