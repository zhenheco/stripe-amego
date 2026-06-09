// 發票持久層抽象（路徑 B：Stripe 收款 → 自接 Amego 開立 TW 發票）。
// `InvoiceStore` 為 SSOT 狀態機介面；預設 D1 實作見 ./d1-store.ts。所有更新皆 immutable：
// 每個方法 INSERT/UPDATE 後重讀整列回傳新物件，呼叫端不就地改既有列。
//
// 狀態機：
//   pending ──issued──▶ issued ──void──▶ voided
//      │                  └──allowance──▶ allowance
//      └──fail──▶ failed ──(retry<max)──排 next_retry_at──▶ 再 issue/再 fail
//                   └──(retry>=max)──▶ DLQ（next_retry_at = NULL）
//
// 冪等：createPendingInvoice 以 stripe_session_id / stripe_invoice_id / stripe_charge_id /
// order_id 任一命中既有列即回傳該列（created=false），呼叫端據此短路、避免重開發票。

export type InvoiceSource = "credits" | "subscription";
export type InvoiceStatus = "pending" | "issued" | "voided" | "allowance" | "failed";

/** 買受人快照（開立當下凍結；載具 / B2B / 捐贈互斥由上游決定）。 */
export interface InvoiceBuyer {
  invoice_type: "b2c" | "b2b";
  buyer_name?: string | null;
  buyer_tax_id?: string | null;
  buyer_email?: string | null;
  carrier_type?: "3J0002" | "CQ0001" | null;
  carrier_id?: string | null;
  npoban?: string | null;
}

/** 建立 pending 發票所需輸入。 */
export interface PendingInvoiceInput {
  source: InvoiceSource;
  orderId: string; // Amego OrderId，全域唯一
  amount: number; // 整數 TWD，含稅總額
  currency?: string; // 預設 'TWD'
  userId?: string | null;
  chapterId?: string | null;
  subscriptionId?: string | null;
  stripeSessionId?: string | null; // 冪等：credits + 訂閱首扣
  stripeInvoiceId?: string | null; // 冪等：訂閱續訂
  stripeChargeId?: string | null; // 冪等：退款對應原發票
  stripePaymentIntentId?: string | null; // 退款反查鍵：開立時即寫入，charge.refunded 以 PI 反查
  buyer: InvoiceBuyer;
}

/** `invoices` 一列（snake_case 對齊 schema；呼叫端直接讀此形狀）。 */
export interface InvoiceRow {
  id: string;
  source: InvoiceSource;
  user_id: string | null;
  chapter_id: string | null;
  subscription_id: string | null;
  order_id: string;
  stripe_session_id: string | null;
  stripe_invoice_id: string | null;
  stripe_charge_id: string | null;
  stripe_payment_intent_id: string | null;
  amount: number;
  currency: string;
  invoice_type: "b2c" | "b2b";
  buyer_name: string | null;
  buyer_tax_id: string | null;
  buyer_email: string | null;
  carrier_type: string | null;
  carrier_id: string | null;
  npoban: string | null;
  amego_invoice_number: string | null;
  amego_random_code: string | null;
  amego_invoice_date: string | null;
  amego_response_json: string | null;
  mof_verify_url: string | null;
  status: InvoiceStatus;
  allowance_number: string | null;
  retry_count: number;
  max_retries: number;
  last_error: string | null;
  next_retry_at: string | null;
  issued_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Amego f0401 開立成功的結果（markIssued 寫入）。 */
export interface AmegoIssueResult {
  invoiceNumber: string;
  randomNumber: string;
  invoiceDate: string; // YYYYMMDD
  rawJson: string;
}

/** Stripe 來源查既有發票的鍵（退款流程用 charge / payment_intent → 原發票）。 */
export interface StripeRef {
  sessionId?: string;
  invoiceId?: string;
  chargeId?: string;
  paymentIntentId?: string;
}

/**
 * 發票持久層介面（狀態機）。預設實作 D1Store（./d1-store.ts）。
 * 換 KV / Postgres / 測試替身時實作此介面即可，fulfillment 不必改。
 */
export interface InvoiceStore {
  /**
   * 建立一張 pending 發票。以 stripeSessionId / stripeInvoiceId / stripeChargeId / orderId
   * 冪等：任一已存在則回傳既有列（created=false），呼叫端據此短路；否則 INSERT pending。
   */
  createPendingInvoice(
    input: PendingInvoiceInput,
    now?: Date,
  ): Promise<{ row: InvoiceRow; created: boolean }>;

  /** 開立成功：pending|failed → issued，寫 Amego 號碼/隨機碼/日期/查驗連結，清空 next_retry_at。 */
  markIssued(invoiceId: string, result: AmegoIssueResult, now?: Date): Promise<InvoiceRow>;

  /**
   * 開立失敗：retry_count+1，寫 last_error/amego_response_json。
   * 未達 max_retries → 排指數退避 next_retry_at = now + 2^retry_count 分鐘；
   * 達 max_retries → DLQ：status 仍 'failed' 但 next_retry_at = NULL（不再排程）。
   */
  markFailed(
    invoiceId: string,
    error: string,
    rawJson: string | null,
    now?: Date,
  ): Promise<InvoiceRow>;

  /** 作廢（同期）：issued → voided，寫 amego_response_json。 */
  markVoided(invoiceId: string, rawJson: string, now?: Date): Promise<InvoiceRow>;

  /** 折讓（部分/全額，可跨期）：issued → allowance，寫 allowance_number + amego_response_json。 */
  markAllowance(
    invoiceId: string,
    allowanceNumber: string,
    rawJson: string,
    now?: Date,
  ): Promise<InvoiceRow>;

  /** 取 scheduled 重試批次：status='failed' AND next_retry_at<=now AND retry_count<max_retries。 */
  listPendingForRetry(now?: Date, limit?: number): Promise<InvoiceRow[]>;

  /** 依 Stripe 來源查既有發票（退款流程用 charge / payment_intent → 原發票）。皆缺則回 null。 */
  findByStripeRef(ref: StripeRef): Promise<InvoiceRow | null>;
}
