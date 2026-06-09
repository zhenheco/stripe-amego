import { describe, it, expect, vi, afterEach } from "vitest";
import {
  isAmegoConfigured,
  amegoSign,
  buildInvoicePayload,
  issueInvoice,
  voidInvoice,
  issueAllowance,
  mofVerifyUrl,
  unixToTaipeiYmd,
} from "./client";
import { AmegoError } from "./errors";
import type { AmegoBuyer, AmegoConfig } from "./types";
import { md5 } from "../md5";

// DI refactor: tests construct an injected AmegoConfig instead of a GuestApiEnv.
const configuredConfig: AmegoConfig = {
  appKey: "test-app-key-xyz",
  merchantId: "12345678",
  endpoint: "https://invoice-api.amego.tw",
};

const b2cBuyer: AmegoBuyer = { invoice_type: "b2c" };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("isAmegoConfigured", () => {
  it("is false when appKey / merchantId are absent", () => {
    expect(isAmegoConfigured({})).toBe(false);
    expect(isAmegoConfigured(null)).toBe(false);
    expect(isAmegoConfigured(undefined)).toBe(false);
  });

  it("is false when only one secret is present", () => {
    expect(isAmegoConfigured({ appKey: "k" })).toBe(false);
    expect(isAmegoConfigured({ merchantId: "123" })).toBe(false);
  });

  it("is true when both secrets are present", () => {
    expect(isAmegoConfigured(configuredConfig)).toBe(true);
  });
});

describe("amegoSign", () => {
  it("equals md5(dataString + timeString + appKey), lowercase hex", () => {
    const data = '{"OrderId":"ord-1","BuyerName":"消費者"}';
    const time = "1700000000";
    const appKey = "test-app-key-xyz";
    const expected = md5(data + time + appKey);
    expect(amegoSign(data, time, appKey)).toBe(expected);
    expect(amegoSign(data, time, appKey)).toMatch(/^[0-9a-f]{32}$/);
  });

  it("matches a precomputed reference vector", () => {
    const data = '{"OrderId":"ord-1","BuyerName":"消費者"}';
    expect(amegoSign(data, "1700000000", "test-app-key-xyz")).toBe(
      "a63e22fff421cd663901658a26441787",
    );
  });
});

describe("buildInvoicePayload amount reconciliation (live-validated, tax-inclusive)", () => {
  // LIVE-VALIDATED (Amego test seller 12345678):
  //  ProductItem.UnitPrice == Amount == GROSS total (含稅) for BOTH b2c and b2b.
  //  TotalAmount == total.
  //  B2C (no tax id, BuyerIdentifier '0000000000'): TaxAmount == 0, SalesAmount == total. PrintMark 'N'.
  //  B2B (tax id): TaxAmount == round((total/1.05)*0.05), SalesAmount == total - TaxAmount. PrintMark 'Y'.
  it.each([
    [500, 0],
    [1200, 0],
    [3500, 0],
    [2500, 0],
  ])("B2C %i → SalesAmount == total, TaxAmount == 0", (amount, expectedTax) => {
    const payload = buildInvoicePayload({
      orderId: `ord-${amount}`,
      amount,
      description: "Guest Autopilot",
      buyer: b2cBuyer,
    });
    expect(payload.TaxAmount).toBe(String(expectedTax));
    expect(payload.SalesAmount).toBe(String(amount));
    expect(payload.TotalAmount).toBe(String(amount));
    expect(payload.ProductItem[0].Amount).toBe(String(amount));
    expect(payload.ProductItem[0].UnitPrice).toBe(String(amount));
    expect(payload.PrintMark).toBe("N");
  });

  it("B2C 500 → Sales 500 / Tax 0 (concrete)", () => {
    const p = buildInvoicePayload({ orderId: "b2c-500", amount: 500, description: "x", buyer: b2cBuyer });
    expect(p.SalesAmount).toBe("500");
    expect(p.TaxAmount).toBe("0");
    expect(p.TotalAmount).toBe("500");
    expect(p.ProductItem[0].Amount).toBe("500");
  });

  it.each([
    [2500, 2381, 119],
    [1050, 1000, 50],
  ])("B2B %i → Sales %i / Tax %i, item Amount == total", (amount, sales, tax) => {
    const p = buildInvoicePayload({
      orderId: `b2b-${amount}`,
      amount,
      description: "x",
      buyer: { invoice_type: "b2b", buyer_tax_id: "53212539", buyer_name: "測試買方公司" },
    });
    expect(p.TaxAmount).toBe(String(tax));
    expect(p.TaxAmount).toBe(String(Math.round((amount / 1.05) * 0.05)));
    expect(p.SalesAmount).toBe(String(sales));
    expect(p.SalesAmount).toBe(String(amount - tax));
    expect(p.TotalAmount).toBe(String(amount));
    // item Amount is the GROSS total for B2B too.
    expect(p.ProductItem[0].Amount).toBe(String(amount));
    expect(p.ProductItem[0].UnitPrice).toBe(String(amount));
  });

  it("sets B2C placeholder buyer fields", () => {
    const p = buildInvoicePayload({ orderId: "o1", amount: 500, description: "x", buyer: b2cBuyer });
    expect(p.BuyerIdentifier).toBe("0000000000");
    expect(p.BuyerName).toBeTruthy();
    expect(p.DonateMark).toBe("0");
  });

  it("maps a B2B buyer (tax id + company name, print mark Y)", () => {
    const p = buildInvoicePayload({
      orderId: "o2",
      amount: 1200,
      description: "x",
      buyer: { invoice_type: "b2b", buyer_tax_id: "12345678", buyer_name: "真禾股份有限公司" },
    });
    expect(p.BuyerIdentifier).toBe("12345678");
    expect(p.BuyerName).toBe("真禾股份有限公司");
    expect(p.PrintMark).toBe("Y");
  });

  it("maps a mobile-barcode carrier (3J0002) with CarrierId1 === CarrierId2", () => {
    const p = buildInvoicePayload({
      orderId: "o3",
      amount: 500,
      description: "x",
      buyer: { invoice_type: "b2c", carrier_type: "3J0002", carrier_id: "/ABC123+" },
    });
    expect(p.CarrierType).toBe("3J0002");
    expect(p.CarrierId1).toBe("/ABC123+");
    expect(p.CarrierId2).toBe("/ABC123+");
    expect(p.DonateMark).toBe("0");
  });

  it("maps a donation (NPOBAN + DonateMark 1), mutually exclusive with carrier", () => {
    const p = buildInvoicePayload({
      orderId: "o4",
      amount: 500,
      description: "x",
      buyer: { invoice_type: "b2c", npoban: "25885" },
    });
    expect(p.NPOBAN).toBe("25885");
    expect(p.DonateMark).toBe("1");
    expect(p.CarrierType).toBeUndefined();
  });
});

describe("issueInvoice", () => {
  it("serializes payload ONCE — the data form field is byte-identical to the signed string", async () => {
    let capturedBody = "";
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      capturedBody = String(init.body);
      // LIVE response shape: snake_case, NO invoice_date — only invoice_time (unix seconds).
      return new Response(
        JSON.stringify({
          code: 0,
          msg: "",
          invoice_number: "AB12345678",
          invoice_time: 1780372800, // 2026-06-02 (Taipei)
          random_number: "4567",
          barcode: "",
          qrcode_left: "",
          qrcode_right: "",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await issueInvoice(configuredConfig, {
      orderId: "ord-byte-1",
      amount: 1200,
      description: "點數 100 點",
      buyer: { invoice_type: "b2c" },
    });

    expect(result.invoiceNumber).toBe("AB12345678");
    expect(result.randomNumber).toBe("4567");
    // invoiceDate is DERIVED from invoice_time via unixToTaipeiYmd (response has no invoice_date).
    expect(result.invoiceDate).toBe("20260602");
    expect(result.invoiceDate).toBe(unixToTaipeiYmd(1780372800));

    // Reparse the form body and recompute sign from the exact data field.
    const params = new URLSearchParams(capturedBody);
    const dataField = params.get("data")!;
    const timeField = params.get("time")!;
    const signField = params.get("sign")!;
    expect(params.get("invoice")).toBe("12345678"); // seller 統編, top-level
    expect(amegoSign(dataField, timeField, "test-app-key-xyz")).toBe(signField);
    // The data field must round-trip to the same payload that produced the sign.
    expect(() => JSON.parse(dataField)).not.toThrow();
    expect(timeField).toMatch(/^\d{10}$/);
  });

  it("parses PascalCase response keys defensively", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            code: 0,
            InvoiceNumber: "CD87654321",
            RandomNumber: "1234",
            InvoiceDate: "20260601",
          }),
          { status: 200 },
        ),
      ),
    );
    const result = await issueInvoice(configuredConfig, {
      orderId: "ord-pascal",
      amount: 500,
      description: "x",
      buyer: b2cBuyer,
    });
    expect(result.invoiceNumber).toBe("CD87654321");
    expect(result.randomNumber).toBe("1234");
    expect(result.invoiceDate).toBe("20260601");
  });

  it("strips a trailing slash from the configured endpoint", async () => {
    let url = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string) => {
        url = u;
        return new Response(
          JSON.stringify({ code: 0, invoice_number: "AB1", random_number: "0001", invoice_time: 1780372800 }),
          { status: 200 },
        );
      }),
    );
    await issueInvoice(
      { ...configuredConfig, endpoint: "https://staging.amego.tw/" },
      { orderId: "ord-slash", amount: 500, description: "x", buyer: b2cBuyer },
    );
    expect(url).toBe("https://staging.amego.tw/json/f0401");
  });

  it("throws AmegoError on non-zero code (e.g. 16 sign error)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ code: 16, msg: "簽名驗證錯誤" }), { status: 200 }),
      ),
    );
    await expect(
      issueInvoice(configuredConfig, { orderId: "o", amount: 500, description: "x", buyer: b2cBuyer }),
    ).rejects.toBeInstanceOf(AmegoError);
    try {
      await issueInvoice(configuredConfig, {
        orderId: "o",
        amount: 500,
        description: "x",
        buyer: b2cBuyer,
      });
    } catch (e) {
      expect((e as AmegoError).code).toBe(16);
      expect((e as AmegoError).msg).toContain("簽名");
    }
  });

  it("throws AmegoError on HTTP error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("upstream down", { status: 503 })),
    );
    await expect(
      issueInvoice(configuredConfig, { orderId: "o", amount: 500, description: "x", buyer: b2cBuyer }),
    ).rejects.toBeInstanceOf(AmegoError);
  });
});

describe("voidInvoice", () => {
  it("posts f0501 with data as an ARRAY whose [0].CancelInvoiceNumber is the invoice number", async () => {
    let url = "";
    let capturedBody = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string, init: RequestInit) => {
        url = u;
        capturedBody = String(init.body);
        return new Response(JSON.stringify({ code: 0, msg: "" }), { status: 200 });
      }),
    );
    const raw = await voidInvoice(configuredConfig, {
      invoiceNumber: "AB12345678",
      invoiceDate: "20260602",
      reason: "退款",
    });
    expect(url).toContain("/json/f0501");
    expect(raw.code).toBe(0);

    // f0501 data MUST be a JSON array (Amego error 3050112 otherwise).
    const params = new URLSearchParams(capturedBody);
    const data = JSON.parse(params.get("data")!);
    expect(Array.isArray(data)).toBe(true);
    expect(data[0].CancelInvoiceNumber).toBe("AB12345678");
    expect(data[0].InvoiceDate).toBe("20260602");
    expect(data[0].CancelReason).toBe("退款");
    // sign must still match the exact data byte string.
    expect(amegoSign(params.get("data")!, params.get("time")!, "test-app-key-xyz")).toBe(
      params.get("sign")!,
    );
  });

  it("falls back invoiceDate to today (YYYYMMDD) when omitted", async () => {
    let capturedBody = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: string, init: RequestInit) => {
        capturedBody = String(init.body);
        return new Response(JSON.stringify({ code: 0 }), { status: 200 });
      }),
    );
    await voidInvoice(configuredConfig, { invoiceNumber: "AB12345678", reason: "退款" });
    const data = JSON.parse(new URLSearchParams(capturedBody).get("data")!);
    expect(data[0].InvoiceDate).toMatch(/^\d{8}$/);
    expect(data[0].CancelDate).toMatch(/^\d{8}$/);
  });

  it("throws AmegoError on non-zero code", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ code: 22, msg: "未啟用" }), { status: 200 })),
    );
    await expect(
      voidInvoice(configuredConfig, { invoiceNumber: "AB12345678", reason: "退款" }),
    ).rejects.toBeInstanceOf(AmegoError);
  });
});

describe("issueAllowance", () => {
  it("posts g0401 with data as an ARRAY (Amego requires array form) and returns the allowance number", async () => {
    let url = "";
    let capturedBody = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string, init: RequestInit) => {
        url = u;
        capturedBody = String(init.body);
        return new Response(
          JSON.stringify({ code: 0, allowance_number: "ALW0001" }),
          { status: 200 },
        );
      }),
    );
    const res = await issueAllowance(configuredConfig, {
      invoiceNumber: "AB12345678",
      items: [{ Description: "點數", Quantity: "1", UnitPrice: "500", Amount: "500" }],
      amount: 500,
    });
    expect(url).toContain("/json/g0401");
    expect(res.allowanceNumber).toBe("ALW0001");

    // g0401 data MUST be a JSON array (Amego error 3050112 otherwise).
    const params = new URLSearchParams(capturedBody);
    const data = JSON.parse(params.get("data")!);
    expect(Array.isArray(data)).toBe(true);
    expect(data[0].AllowanceNumber).toBe("AB12345678");
    expect(data[0].AllowanceDate).toMatch(/^\d{8}$/);
    expect(Array.isArray(data[0].ProductItem)).toBe(true);
    expect(amegoSign(params.get("data")!, params.get("time")!, "test-app-key-xyz")).toBe(
      params.get("sign")!,
    );
  });
});

describe("unixToTaipeiYmd", () => {
  it("converts a known unix timestamp to YYYYMMDD in +08:00", () => {
    // 1780372800 = 2026-06-02 04:00 UTC = 2026-06-02 12:00 Taipei.
    expect(unixToTaipeiYmd(1780372800)).toBe("20260602");
  });

  it("uses the Taipei calendar day across the UTC midnight boundary", () => {
    // 1780327800 = 2026-06-01 15:30 UTC = 2026-06-01 23:30 Taipei (still 06-01).
    expect(unixToTaipeiYmd(1780327800)).toBe("20260601");
    // +1h (00:30 Taipei next day) rolls to 06-02.
    expect(unixToTaipeiYmd(1780327800 + 3600)).toBe("20260602");
  });
});

describe("mofVerifyUrl", () => {
  it("builds the 財政部 consumer-verify URL from invoice number + random code", () => {
    const url = mofVerifyUrl("AB12345678", "4567");
    expect(url).toContain("einvoice.nat.gov.tw");
    expect(url).toContain("AB12345678");
    expect(url).toContain("4567");
  });
});
