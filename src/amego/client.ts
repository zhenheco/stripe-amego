// Amego 電子發票 client（路徑 B：Stripe 收款 → 自接 Amego 開立 TW 發票）。
// Cloudflare Workers 友善：只用 fetch + 本地 MD5（../md5.ts），不依賴 Node SDK。
//
// AUTH（所有端點共用）：application/x-www-form-urlencoded POST，恰好 4 個欄位：
//   invoice = 賣方統編（top-level，非 data 內），data = payload JSON 序列化「一次」的 UTF-8 字串，
//   time = 當下 Unix 秒（10 位字串），sign = md5(dataString + timeString + appKey) 的小寫 hex。
// CRITICAL：餵給 MD5 的 byte string 必須與 'data' form 欄位 byte-identical（序列化一次、兩處共用），
//   否則 Amego 回 error 16（簽名驗證錯誤）。
//
// 端點：/json/f0401 開立、/json/f0501 作廢、/json/g0401 折讓、/json/g0501 作廢折讓。
//
// DI 重構：不再讀 GuestApiEnv；改由呼叫端注入 AmegoConfig {merchantId, appKey, endpoint}。

import { md5 } from "../md5";
import { AmegoError } from "./errors";
import type {
  AmegoBuyer,
  AmegoConfig,
  AmegoInvoicePayload,
  AmegoProductItem,
} from "./types";

/** 兩個 secret 都在才算已設定（缺一律走 placeholder 流程，不丟錯）。 */
export function isAmegoConfigured(config: Partial<AmegoConfig> | null | undefined): boolean {
  return Boolean(config?.appKey) && Boolean(config?.merchantId);
}

/** sign = md5(dataString + timeString + appKey)，小寫 hex。dataString 必須與 form 'data' 欄位 byte-identical。 */
export function amegoSign(dataString: string, timeSeconds: string, appKey: string): string {
  return md5(dataString + timeSeconds + appKey);
}

/**
 * 由「含稅總額」推導金額並映射買受人資訊，產出 f0401 payload。
 * ProductItem 一律含稅(total)，TotalAmount = total。B2C（無統編）：TaxAmount=0、SalesAmount=total；
 * B2B（有統編）：TaxAmount=round(total/1.05×0.05)、SalesAmount=total−TaxAmount。
 * 載具 / B2B / 捐贈互斥，依「捐贈 > 載具」優先序映射；B2B 走統編 + 列印（PrintMark='Y'）。
 */
export function buildInvoicePayload(opts: {
  orderId: string;
  amount: number;
  description: string;
  buyer: AmegoBuyer;
}): AmegoInvoicePayload {
  const total = Math.round(opts.amount);
  const isB2b = opts.buyer.invoice_type === "b2b";

  // Amego/MOF 慣例（實機 + 雲端行動科技 B2C 規格 + Go MIG SDK 交叉確認）：
  //  ProductItem 一律「含稅」(= total)，TotalAmount 一律 = total。
  //  B2B（有統編）：TaxAmount = round(total/1.05 × 0.05)，SalesAmount = total − TaxAmount（未稅淨額）。
  //  B2C（無統編 0000000000）：沒登打統編 → TaxAmount = 0，SalesAmount = total（含稅銷售額）。
  const taxAmount = isB2b ? Math.round((total / 1.05) * 0.05) : 0;
  const salesAmount = total - taxAmount;

  const productItem: AmegoProductItem = {
    Description: opts.description,
    Quantity: "1",
    UnitPrice: String(total),
    Amount: String(total),
    Remark: "",
    TaxType: "1",
  };

  const payload: AmegoInvoicePayload = {
    OrderId: opts.orderId,
    BuyerIdentifier: isB2b ? (opts.buyer.buyer_tax_id ?? "0000000000") : "0000000000",
    BuyerName: isB2b ? (opts.buyer.buyer_name ?? "") : (opts.buyer.buyer_name ?? "消費者"),
    ProductItem: [productItem],
    SalesAmount: String(salesAmount),
    FreeTaxSalesAmount: "0",
    ZeroTaxSalesAmount: "0",
    TaxType: "1",
    TaxRate: "0.05",
    TaxAmount: String(taxAmount),
    TotalAmount: String(total),
    PrintMark: isB2b ? "Y" : "N",
    DonateMark: "0",
  };

  // 互斥優先序：捐贈 > 載具（B2B 兩者都不帶）。
  if (!isB2b && opts.buyer.npoban) {
    payload.NPOBAN = opts.buyer.npoban;
    payload.DonateMark = "1";
  } else if (!isB2b && opts.buyer.carrier_type && opts.buyer.carrier_id) {
    payload.CarrierType = opts.buyer.carrier_type;
    payload.CarrierId1 = opts.buyer.carrier_id;
    payload.CarrierId2 = opts.buyer.carrier_id;
  }

  return payload;
}

/** Unix 秒 → 台北時區（UTC+8）YYYYMMDD（Amego f0501/g0401 需原發票日期；f0401 回應只給 invoice_time）。 */
export function unixToTaipeiYmd(unixSeconds: number): string {
  const d = new Date((unixSeconds + 8 * 3600) * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

/** 取得回應的 string 欄位，依 snake_case → PascalCase → 常見變體防禦性解析。 */
function pickField(json: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = json[key];
    if (typeof value === "string" && value.length > 0) return value;
    if (typeof value === "number") return String(value);
  }
  return undefined;
}

/** 共用：序列化一次 → 組 form → 簽 → POST → 解 JSON（非零 code 或 HTTP 失敗丟 AmegoError）。 */
async function amegoPost(
  config: AmegoConfig,
  path: string,
  payload: unknown,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<Record<string, unknown>> {
  // 序列化一次，data 欄位與 sign 共用同一 byte string（避免 error 16）。
  const dataString = JSON.stringify(payload);
  const timeString = String(nowSeconds);
  const sign = amegoSign(dataString, timeString, config.appKey);

  const form = new URLSearchParams();
  form.set("invoice", config.merchantId);
  form.set("data", dataString);
  form.set("time", timeString);
  form.set("sign", sign);

  const host = config.endpoint.replace(/\/+$/, "");
  const res = await fetch(`${host}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new AmegoError(res.status, `HTTP ${res.status}`, text);
  }

  const json = (await res.json()) as Record<string, unknown>;
  const code = typeof json.code === "number" ? json.code : Number(json.code);
  if (code !== 0) {
    const msg = typeof json.msg === "string" ? json.msg : "unknown";
    throw new AmegoError(Number.isNaN(code) ? -1 : code, msg, json);
  }
  return json;
}

/** 開立發票（f0401，auto-assign）。序列化一次共用 data + sign；防禦性解析回應。 */
export async function issueInvoice(
  config: AmegoConfig,
  opts: { orderId: string; amount: number; description: string; buyer: AmegoBuyer },
): Promise<{ invoiceNumber: string; randomNumber: string; invoiceDate: string; rawJson: unknown }> {
  const payload = buildInvoicePayload(opts);
  const json = await amegoPost(config, "/json/f0401", payload);

  const invoiceNumber = pickField(json, ["invoice_number", "InvoiceNumber", "invoiceNumber"]) ?? "";
  const randomNumber = pickField(json, ["random_number", "RandomNumber", "randomNumber"]) ?? "";
  // f0401 回應無 invoice_date，只給 invoice_time（unix 秒）→ 導為台北 YYYYMMDD。
  const invoiceTime = pickField(json, ["invoice_time", "InvoiceTime", "invoiceTime"]);
  const invoiceDate = invoiceTime
    ? unixToTaipeiYmd(Number(invoiceTime))
    : (pickField(json, ["invoice_date", "InvoiceDate", "invoiceDate"]) ?? "");

  return { invoiceNumber, randomNumber, invoiceDate, rawJson: json };
}

/**
 * 作廢發票（f0501）。Amego f0501 的 data 必為「陣列字串」（error 3050112）；
 * 需帶原發票號 + 原發票日期。invoiceDate 缺省時以今日回退（同期作廢）。
 */
export async function voidInvoice(
  config: AmegoConfig,
  opts: { invoiceNumber: string; invoiceDate?: string; reason: string },
): Promise<Record<string, unknown>> {
  const today = unixToTaipeiYmd(Math.floor(Date.now() / 1000));
  return amegoPost(config, "/json/f0501", [
    {
      CancelInvoiceNumber: opts.invoiceNumber,
      InvoiceDate: opts.invoiceDate ?? today,
      CancelDate: today,
      CancelReason: opts.reason,
      Remark: "",
    },
  ]);
}

/**
 * 開立折讓單（g0401）。Amego g0401 的 data 必為「陣列字串」（同 f0501，否則 error 3050112）；
 * 每個元素帶 AllowanceNumber（= 原發票號，折讓對象）、AllowanceDate（今日 YYYYMMDD）、
 * BuyerIdentifier、ProductItem（陣列；折讓品項單價為「未稅」/tax-exclusive）、TaxAmount、TotalAmount。
 * 防禦性解析折讓單號。
 *
 * NOTE: g0401 field names not yet live-validated (full-void f0501 is; partial-refund allowance
 *   pending a live g0401 test — see backlog).
 */
export async function issueAllowance(
  config: AmegoConfig,
  opts: {
    invoiceNumber: string;
    items: AmegoProductItem[] | Record<string, unknown>[];
    amount: number;
    buyerIdentifier?: string;
  },
): Promise<{ allowanceNumber: string; rawJson: unknown }> {
  const total = Math.round(opts.amount);
  const json = await amegoPost(config, "/json/g0401", [
    {
      AllowanceNumber: opts.invoiceNumber,
      AllowanceDate: unixToTaipeiYmd(Math.floor(Date.now() / 1000)),
      BuyerIdentifier: opts.buyerIdentifier ?? "0000000000",
      ProductItem: opts.items,
      TaxAmount: "0",
      TotalAmount: String(total),
    },
  ]);
  const allowanceNumber =
    pickField(json, ["allowance_number", "AllowanceNumber", "allowanceNumber"]) ?? "";
  return { allowanceNumber, rawJson: json };
}

/** 財政部電子發票查驗系統的消費者查驗連結。 */
export function mofVerifyUrl(invoiceNumber: string, randomCode: string): string {
  const params = new URLSearchParams({
    invTerm: "",
    invNum: invoiceNumber,
    randomNumber: randomCode,
  });
  return `https://www.einvoice.nat.gov.tw/portal/btc/audit/Lon501w?${params.toString()}`;
}
