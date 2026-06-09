import { describe, it, expect } from "vitest";
import {
  invoiceInputSchema,
  toInvoiceBuyer,
  DEFAULT_CLOUD_INVOICE,
} from "./schema";

/**
 * Behavior 11 (verbatim): zod invoice input schema per carrier/B2B rule.
 * Each rejection asserts the documented error key.
 */
describe("invoiceInputSchema — accepts valid carriers / B2B", () => {
  it("accepts a valid mobile barcode (/ABC1234 → 3J0002)", () => {
    const result = invoiceInputSchema.safeParse({
      carrierType: "MOBILE",
      carrierId: "/ABC1234",
    });
    expect(result.success).toBe(true);
  });

  it("accepts a valid natural-person certificate (AB12345678901234 → CQ0001)", () => {
    const result = invoiceInputSchema.safeParse({
      carrierType: "CERTIFICATE",
      carrierId: "AB12345678901234",
    });
    expect(result.success).toBe(true);
  });

  it("accepts a valid donation code (25885)", () => {
    const result = invoiceInputSchema.safeParse({
      carrierType: "DONATE",
      npoban: "25885",
    });
    expect(result.success).toBe(true);
  });

  it("accepts a valid B2B (8-digit tax id + company name)", () => {
    const result = invoiceInputSchema.safeParse({
      buyerTaxId: "12345678",
      buyerName: "光貿科技股份有限公司",
    });
    expect(result.success).toBe(true);
  });
});

/** Helper: gather all refinement error keys (zod message strings) from a failed parse. */
function errorKeys(input: unknown): string[] {
  const result = invoiceInputSchema.safeParse(input);
  if (result.success) return [];
  return result.error.issues.map((issue) => issue.message);
}

describe("invoiceInputSchema — rejects invalid input with the documented error key", () => {
  it("rejects a 7-char mobile barcode missing the leading slash (carrier_id_required)", () => {
    expect(errorKeys({ carrierType: "MOBILE", carrierId: "ABC1234" })).toContain(
      "carrier_id_required",
    );
  });

  it("rejects a malformed certificate (carrier_id_required)", () => {
    expect(
      errorKeys({ carrierType: "CERTIFICATE", carrierId: "A1234567890123" }),
    ).toContain("carrier_id_required");
  });

  it("rejects a 2-digit donation code (donation_code_invalid)", () => {
    expect(errorKeys({ carrierType: "DONATE", npoban: "25" })).toContain(
      "donation_code_invalid",
    );
  });

  it("rejects a 7-digit tax id (zod regex ^\\d{8}$)", () => {
    const result = invoiceInputSchema.safeParse({
      buyerTaxId: "1234567",
      buyerName: "某公司",
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((i) => i.message)).toContain(
        "tax_id_must_be_8_digits",
      );
    }
  });

  it("rejects B2B without a buyer name (b2b_requires_buyer_name)", () => {
    expect(errorKeys({ buyerTaxId: "12345678" })).toContain(
      "b2b_requires_buyer_name",
    );
  });

  it("rejects carrier + tax_id together (carrier_b2b_mutual_exclusive)", () => {
    expect(
      errorKeys({
        carrierType: "MOBILE",
        carrierId: "/ABC1234",
        buyerTaxId: "12345678",
        buyerName: "某公司",
      }),
    ).toContain("carrier_b2b_mutual_exclusive");
  });
});

describe("toInvoiceBuyer — maps validated input to the amego buyer snapshot", () => {
  it("maps a mobile barcode to carrier_type 3J0002", () => {
    const parsed = invoiceInputSchema.parse({
      carrierType: "MOBILE",
      carrierId: "/ABC1234",
    });
    expect(toInvoiceBuyer(parsed)).toEqual({
      invoice_type: "b2c",
      buyer_name: null,
      buyer_tax_id: null,
      buyer_email: null,
      carrier_type: "3J0002",
      carrier_id: "/ABC1234",
      npoban: null,
    });
  });

  it("maps a certificate to carrier_type CQ0001", () => {
    const parsed = invoiceInputSchema.parse({
      carrierType: "CERTIFICATE",
      carrierId: "AB12345678901234",
    });
    const buyer = toInvoiceBuyer(parsed);
    expect(buyer.carrier_type).toBe("CQ0001");
    expect(buyer.carrier_id).toBe("AB12345678901234");
  });

  it("maps a donation to npoban (no carrier)", () => {
    const parsed = invoiceInputSchema.parse({
      carrierType: "DONATE",
      npoban: "25885",
    });
    const buyer = toInvoiceBuyer(parsed);
    expect(buyer.npoban).toBe("25885");
    expect(buyer.carrier_type).toBeNull();
    expect(buyer.carrier_id).toBeNull();
  });

  it("maps B2B to invoice_type b2b with tax id + name", () => {
    const parsed = invoiceInputSchema.parse({
      buyerTaxId: "12345678",
      buyerName: "光貿科技股份有限公司",
      buyerEmail: "ap@example.com",
    });
    const buyer = toInvoiceBuyer(parsed);
    expect(buyer.invoice_type).toBe("b2b");
    expect(buyer.buyer_tax_id).toBe("12345678");
    expect(buyer.buyer_name).toBe("光貿科技股份有限公司");
    expect(buyer.buyer_email).toBe("ap@example.com");
    expect(buyer.carrier_type).toBeNull();
  });
});

describe("DEFAULT_CLOUD_INVOICE — b2c cloud invoice default", () => {
  it("is a b2c buyer with no carrier and placeholder name 消費者", () => {
    expect(DEFAULT_CLOUD_INVOICE).toEqual({
      invoice_type: "b2c",
      buyer_name: "消費者",
      buyer_tax_id: null,
      buyer_email: null,
      carrier_type: null,
      carrier_id: null,
      npoban: null,
    });
  });
});
