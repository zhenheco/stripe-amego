// Amego 電子發票 client 型別（路徑 B：Stripe 收款 → 自接 Amego 開立 TW 發票）。

/**
 * Amego 設定（由 host 注入；secret 不落地 log）。
 * 取代原本的 `getAmegoConfig(env)` 內部解析：呼叫端負責把 STRIPE_ / AMEGO_ env
 * 映射成此形狀（見 ../config.ts 的 fromEnv）。
 */
export interface AmegoConfig {
  merchantId: string;
  appKey: string;
  /** API host，例如 https://invoice-api.amego.tw（尾斜線由 client 去除）。 */
  endpoint: string;
}

/** 買受人資訊。載具 / B2B / 捐贈三者互斥（呼叫端負責，buildInvoicePayload 依優先序映射）。 */
export interface AmegoBuyer {
  invoice_type: "b2c" | "b2b";
  buyer_name?: string;
  buyer_tax_id?: string;
  buyer_email?: string;
  carrier_type?: "3J0002" | "CQ0001" | null; // 3J0002 手機條碼 / CQ0001 自然人憑證
  carrier_id?: string;
  npoban?: string; // 捐贈碼（3-7 位）
}

/** f0401 單一品項。 */
export interface AmegoProductItem {
  Description: string;
  Quantity: string;
  UnitPrice: string;
  Amount: string;
  Remark: string;
  TaxType: string;
}

/** f0401 開立發票 payload。 */
export interface AmegoInvoicePayload {
  OrderId: string;
  BuyerIdentifier: string;
  BuyerName: string;
  ProductItem: AmegoProductItem[];
  SalesAmount: string;
  FreeTaxSalesAmount: string;
  ZeroTaxSalesAmount: string;
  TaxType: string;
  TaxRate: string;
  TaxAmount: string;
  TotalAmount: string;
  PrintMark: string;
  DonateMark: string;
  CarrierType?: string;
  CarrierId1?: string;
  CarrierId2?: string;
  NPOBAN?: string;
}
