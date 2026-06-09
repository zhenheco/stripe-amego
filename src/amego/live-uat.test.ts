// 真機 UAT（live）— 對 Amego 測試賣方端點實際開立 + 作廢發票，驗證簽章、B2C/B2B 金額、回應、作廢。
//
// 預設 SKIP；僅在顯式 RUN_AMEGO_LIVE=1 且注入測試憑證時執行：
//   export AMEGO_TEST_APP_KEY=<your Amego test app key>
//   export AMEGO_TEST_MERCHANT_ID=<your Amego test merchant id>
//   RUN_AMEGO_LIVE=1 npm test -- src/amego/live-uat.test.ts
//
// Amego 官方測試賣方（統編 12345678）— 不報送國稅局。每張開立後立即作廢清理。
// 載具/捐贈需「真實存在」的載具碼（Amego 會驗存在性），無法用假碼 UAT，故此處只測雲端/B2B。

import { describe, expect, it } from "vitest";
import type { AmegoConfig, AmegoBuyer } from "./types";
import { issueInvoice, mofVerifyUrl, voidInvoice } from "./client";

const liveEnv =
  (globalThis as typeof globalThis & {
    process?: { env?: Record<string, string | undefined> };
  }).process?.env ?? {};

const RUN = liveEnv.RUN_AMEGO_LIVE === "1";
const config: AmegoConfig = {
  appKey: liveEnv.AMEGO_TEST_APP_KEY ?? "",
  merchantId: liveEnv.AMEGO_TEST_MERCHANT_ID ?? "",
  endpoint: liveEnv.AMEGO_TEST_ENDPOINT ?? "https://invoice-api.amego.tw",
};
const run = RUN && config.appKey && config.merchantId ? describe : describe.skip;

run("Amego live UAT (test seller)", () => {
  const cases: Array<{ name: string; amount: number; buyer: AmegoBuyer }> = [
    { name: "B2C 雲端發票 NT$500", amount: 500, buyer: { invoice_type: "b2c", buyer_name: "UAT消費者" } },
    { name: "B2C 雲端發票 NT$1200", amount: 1200, buyer: { invoice_type: "b2c" } },
    { name: "B2B 統編 NT$2500", amount: 2500, buyer: { invoice_type: "b2b", buyer_tax_id: "53212539", buyer_name: "測試買方股份有限公司" } },
  ];

  for (const [i, c] of cases.entries()) {
    it(`issue → verify → void: ${c.name}`, async () => {
      const orderId = `GAUAT-${Date.now()}-${i}`;
      const res = await issueInvoice(config, { orderId, amount: c.amount, description: `UAT ${c.name}`, buyer: c.buyer });
      // eslint-disable-next-line no-console
      console.log(`\n[ISSUE ${c.name}] number=${res.invoiceNumber} random=${res.randomNumber} date=${res.invoiceDate}`);
      console.log(`  mofVerify=${mofVerifyUrl(res.invoiceNumber, res.randomNumber)}`);
      expect(res.invoiceNumber, "invoiceNumber 應非空").not.toBe("");
      expect(res.randomNumber).not.toBe("");
      expect(res.invoiceDate, "invoiceDate 應由 invoice_time 導出（YYYYMMDD）").toMatch(/^\d{8}$/);

      const v = await voidInvoice(config, { invoiceNumber: res.invoiceNumber, invoiceDate: res.invoiceDate, reason: "UAT cleanup" });
      // eslint-disable-next-line no-console
      console.log(`[VOID ${c.name}] ${JSON.stringify(v)}`);
      expect(Number(v.code), "作廢應回 code=0").toBe(0);
    });
  }
});
