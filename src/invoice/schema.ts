import { z } from "zod";

/**
 * Amego e-invoice buyer input schema (Path B: Stripe + self-接 Amego).
 *
 * The client-facing carrier vocabulary is intentionally app-friendly
 * (MOBILE / CERTIFICATE / DONATE); the Amego f0401 carrier codes
 * (3J0002 / CQ0001) are an implementation detail produced by
 * {@link toInvoiceBuyer}, so the UI never has to know them.
 *
 * Mutual exclusivity (enforced by refinements):
 *   - carrier (MOBILE/CERTIFICATE) OR donation (DONATE) OR B2B (buyerTaxId)
 *   - never a carrier/donation together with a B2B tax id.
 */

// Carrier / B2B regexes, reused by both validation and callers.
export const MOBILE_CARRIER_REGEX = /^\/[A-Z0-9.\-+]{7}$/;
export const CERTIFICATE_CARRIER_REGEX = /^[A-Z]{2}\d{14}$/;
export const DONATION_CODE_REGEX = /^\d{3,7}$/;
export const TAX_ID_REGEX = /^\d{8}$/;

export const carrierTypeEnum = z.enum(["MOBILE", "CERTIFICATE", "DONATE"]);
export type CarrierTypeInput = z.infer<typeof carrierTypeEnum>;

const baseInvoiceObject = z.object({
  buyerName: z.string().trim().max(60).optional(),
  buyerTaxId: z
    .string()
    .trim()
    .regex(TAX_ID_REGEX, "tax_id_must_be_8_digits")
    .optional(),
  buyerEmail: z.string().trim().email().max(120).optional(),
  carrierType: carrierTypeEnum.optional(),
  carrierId: z.string().trim().optional(),
  npoban: z.string().trim().optional(),
});

export const invoiceInputSchema = baseInvoiceObject
  // B2B: a tax id requires a non-empty buyer/company name.
  .refine((d) => !d.buyerTaxId || !!(d.buyerName && d.buyerName.length > 0), {
    message: "b2b_requires_buyer_name",
    path: ["buyerName"],
  })
  // Carrier id must match its carrier-type regex for MOBILE / CERTIFICATE.
  .refine(
    (d) => {
      if (d.carrierType === "MOBILE") {
        return !!d.carrierId && MOBILE_CARRIER_REGEX.test(d.carrierId);
      }
      if (d.carrierType === "CERTIFICATE") {
        return !!d.carrierId && CERTIFICATE_CARRIER_REGEX.test(d.carrierId);
      }
      return true;
    },
    { message: "carrier_id_required", path: ["carrierId"] },
  )
  // Donation requires a valid 3-7 digit donation code.
  .refine(
    (d) =>
      d.carrierType !== "DONATE" ||
      (!!d.npoban && DONATION_CODE_REGEX.test(d.npoban)),
    { message: "donation_code_invalid", path: ["npoban"] },
  )
  // Carrier / donation and a B2B tax id are mutually exclusive.
  .refine((d) => !(d.carrierType && d.buyerTaxId), {
    message: "carrier_b2b_mutual_exclusive",
    path: ["carrierType"],
  });

export type InvoiceInput = z.infer<typeof invoiceInputSchema>;

/** Amego buyer snapshot shape (matches amego.ts InvoiceBuyer). */
export interface InvoiceBuyer {
  invoice_type: "b2c" | "b2b";
  buyer_name: string | null;
  buyer_tax_id: string | null;
  buyer_email: string | null;
  carrier_type: "3J0002" | "CQ0001" | null;
  carrier_id: string | null;
  npoban: string | null;
}

// Client carrier vocabulary -> Amego f0401 carrier code.
const CARRIER_TYPE_TO_AMEGO: Record<"MOBILE" | "CERTIFICATE", "3J0002" | "CQ0001"> = {
  MOBILE: "3J0002",
  CERTIFICATE: "CQ0001",
};

/**
 * Map a validated invoice input to the immutable Amego buyer snapshot.
 * DONATE carries no Amego carrier_type (the donation is expressed via npoban).
 */
export function toInvoiceBuyer(input: InvoiceInput): InvoiceBuyer {
  const isB2B = !!input.buyerTaxId;
  const carrier_type =
    input.carrierType === "MOBILE" || input.carrierType === "CERTIFICATE"
      ? CARRIER_TYPE_TO_AMEGO[input.carrierType]
      : null;

  return {
    invoice_type: isB2B ? "b2b" : "b2c",
    buyer_name: input.buyerName ?? null,
    buyer_tax_id: input.buyerTaxId ?? null,
    buyer_email: input.buyerEmail ?? null,
    carrier_type,
    carrier_id: carrier_type ? (input.carrierId ?? null) : null,
    npoban: input.carrierType === "DONATE" ? (input.npoban ?? null) : null,
  };
}

/** Default 雲端發票 buyer snapshot — B2C, no carrier, placeholder name. */
export const DEFAULT_CLOUD_INVOICE: InvoiceBuyer = {
  invoice_type: "b2c",
  buyer_name: "消費者",
  buyer_tax_id: null,
  buyer_email: null,
  carrier_type: null,
  carrier_id: null,
  npoban: null,
};
