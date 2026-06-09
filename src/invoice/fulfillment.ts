// 發票開立編排（路徑 B：Stripe 收款 → 自接 Amego）。
// fulfillInvoice 同時供 webhook（首次）與 retry cron 使用，流程：
//   1. createPendingInvoice（冪等）；若 created=false 且已 issued → action:'duplicate'（短路，不重開）。
//   2. amegoConfig 缺/未設定 → 留 pending，action:'placeholder'，絕不丟錯（對齊 Stripe-absent placeholder）。
//   3. 否則 issueInvoice → markIssued → action:'issued'；
//      AmegoError / 網路錯誤 → markFailed → action:'failed'（絕不 rethrow，webhook 仍須 ack Stripe 200）。
// retryInvoice 重用同一 issue→markIssued/markFailed 邏輯，給重試 cron 對既有 failed 列重跑。
//
// description 由 source 推導：credits → '體驗點數 N 點'、subscription → '分會訂閱 <plan>'。
//
// DI 重構：不再讀 (db, env)；改注入 (store: InvoiceStore, amegoConfig: AmegoConfig | null)。

import { isAmegoConfigured, issueInvoice } from "../amego/client";
import { AmegoError } from "../amego/errors";
import type { AmegoBuyer, AmegoConfig } from "../amego/types";
import type { InvoiceRow, InvoiceStore, PendingInvoiceInput } from "./store";

/** fulfillInvoice 輸入：PendingInvoiceInput 外加 description 推導所需的來源欄位。 */
export interface FulfillInvoiceInput extends PendingInvoiceInput {
  creditPoints?: number; // source==='credits' 時的點數（用於 '體驗點數 N 點'）
  planLabel?: string; // source==='subscription' 時的方案名（用於 '分會訂閱 <plan>'）
}

/** fulfillInvoice / retryInvoice 的結果動作。 */
export type FulfillAction = "issued" | "failed" | "placeholder" | "duplicate";

/** 編排結果。failed 時帶 error 訊息；其餘不帶。 */
export interface FulfillResult {
  action: FulfillAction;
  row: InvoiceRow;
  error?: string;
}

/** 由發票來源 + 數量/方案推導品項描述（開給 Amego ProductItem.Description）。 */
function deriveDescription(input: FulfillInvoiceInput): string {
  if (input.source === "credits") {
    return `體驗點數 ${input.creditPoints ?? 0} 點`;
  }
  return `分會訂閱 ${input.planLabel ?? ""}`.trimEnd();
}

/** InvoiceRow 的買受人快照 → Amego buyer（null → undefined，型別對齊 AmegoBuyer）。 */
function rowToBuyer(row: InvoiceRow): AmegoBuyer {
  return {
    invoice_type: row.invoice_type,
    buyer_name: row.buyer_name ?? undefined,
    buyer_tax_id: row.buyer_tax_id ?? undefined,
    buyer_email: row.buyer_email ?? undefined,
    carrier_type: (row.carrier_type as AmegoBuyer["carrier_type"]) ?? undefined,
    carrier_id: row.carrier_id ?? undefined,
    npoban: row.npoban ?? undefined,
  };
}

/**
 * 對一列發票執行 Amego 開立 → markIssued / markFailed。
 * 成功 → {action:'issued'}；AmegoError 或網路錯誤 → markFailed → {action:'failed'}（不 rethrow）。
 * 共用於 fulfillInvoice 首次與 retryInvoice 重試。
 */
async function issueAndRecord(
  store: InvoiceStore,
  amegoConfig: AmegoConfig,
  row: InvoiceRow,
  description: string,
  now: Date,
): Promise<FulfillResult> {
  try {
    const result = await issueInvoice(amegoConfig, {
      orderId: row.order_id,
      amount: row.amount,
      description,
      buyer: rowToBuyer(row),
    });
    const issued = await store.markIssued(
      row.id,
      {
        invoiceNumber: result.invoiceNumber,
        randomNumber: result.randomNumber,
        invoiceDate: result.invoiceDate,
        rawJson: JSON.stringify(result.rawJson),
      },
      now,
    );
    return { action: "issued", row: issued };
  } catch (err) {
    const message =
      err instanceof AmegoError
        ? `Amego ${err.code}: ${err.msg}`
        : err instanceof Error
          ? err.message
          : String(err);
    const rawJson =
      err instanceof AmegoError && err.rawJson !== undefined ? JSON.stringify(err.rawJson) : null;
    const failed = await store.markFailed(row.id, message, rawJson, now);
    return { action: "failed", row: failed, error: message };
  }
}

/**
 * 開立發票（webhook / retry 共用入口）。
 * 冪等 + graceful placeholder + 失敗不丟錯（webhook 仍 ack Stripe 200）。
 * amegoConfig 為 null 或未設定（缺 key）時走 placeholder。
 */
export async function fulfillInvoice(
  store: InvoiceStore,
  amegoConfig: AmegoConfig | null,
  input: FulfillInvoiceInput,
  now: Date = new Date(),
): Promise<FulfillResult> {
  const { row, created } = await store.createPendingInvoice(input, now);

  // 冪等短路：已開立過 → 不重開。
  if (!created && row.status === "issued") {
    return { action: "duplicate", row };
  }

  // Graceful placeholder：config 缺/keys 缺 → 留 pending，絕不丟錯、不打 Amego。
  if (!amegoConfig || !isAmegoConfigured(amegoConfig)) {
    return { action: "placeholder", row };
  }

  return issueAndRecord(store, amegoConfig, row, deriveDescription(input), now);
}

/**
 * 重試一列既有發票（retry cron 用）。重用 issueAndRecord 的 issue→markIssued/markFailed 邏輯。
 * source 已凍結在列上 → 由列重建 description。
 */
export async function retryInvoice(
  store: InvoiceStore,
  amegoConfig: AmegoConfig | null,
  row: InvoiceRow,
  now: Date = new Date(),
): Promise<FulfillResult> {
  if (!amegoConfig || !isAmegoConfigured(amegoConfig)) {
    return { action: "placeholder", row };
  }
  const description = deriveDescriptionFromRow(row);
  return issueAndRecord(store, amegoConfig, row, description, now);
}

/** 由既有列推導 description（重試時無原始 creditPoints/planLabel；以列上欄位重建）。 */
function deriveDescriptionFromRow(row: InvoiceRow): string {
  if (row.source === "credits") {
    return `體驗點數 ${Math.round(row.amount)} 點`;
  }
  return "分會訂閱";
}

/**
 * 對「已驗證」的 Stripe 事件開立發票（generic 組合點）。
 * host 先在自家 webhook 驗簽 + 做業務 side effect（加點數 / 啟用訂閱），再呼叫此函式把
 * 發票部分交給 package。mapEvent 由 host 提供：把 verified event 映成 FulfillInvoiceInput
 * （回 null 代表此事件不需開發票，直接略過）。
 *
 * BOUNDARY：此函式只負責「開發票」，不碰 host 的 credit/subscription 業務狀態。
 */
export async function processStripeInvoiceEvent<TEvent>(
  event: TEvent,
  deps: {
    store: InvoiceStore;
    amegoConfig: AmegoConfig | null;
    mapEvent: (event: TEvent) => FulfillInvoiceInput | null;
  },
  now: Date = new Date(),
): Promise<FulfillResult | null> {
  const input = deps.mapEvent(event);
  if (!input) return null;
  return fulfillInvoice(deps.store, deps.amegoConfig, input, now);
}
