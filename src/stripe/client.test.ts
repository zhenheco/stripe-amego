import { describe, it, expect, vi, afterEach } from "vitest";
import {
  toStripeForm,
  verifyStripeSignature,
  extractTwInvoice,
  getChargeId,
  createCreditCheckout,
  createSubscriptionCheckout,
  stripeMajorToMinor,
  stripeMinorToMajor,
  type StripeConfig,
} from "./client";

describe("stripeMajorToMinor / stripeMinorToMajor", () => {
  it("multiplies/divides by 100 for two-decimal currencies (twd, usd)", () => {
    // TWD is a TWO-decimal Stripe currency: NT$500 display → 50000 minor units.
    expect(stripeMajorToMinor(500, "twd")).toBe(50000);
    expect(stripeMajorToMinor(1800, "twd")).toBe(180000);
    expect(stripeMajorToMinor(9.99, "usd")).toBe(999);
    // Round-trip back to the major (display) value.
    expect(stripeMinorToMajor(50000, "twd")).toBe(500);
    expect(stripeMinorToMajor(180000, "twd")).toBe(1800);
    expect(stripeMinorToMajor(50000)).toBe(500); // default currency = twd
  });

  it("passes through ×1 for zero-decimal currencies (jpy, krw)", () => {
    expect(stripeMajorToMinor(500, "jpy")).toBe(500);
    expect(stripeMajorToMinor(500, "JPY")).toBe(500); // case-insensitive
    expect(stripeMajorToMinor(1000, "krw")).toBe(1000);
    expect(stripeMinorToMajor(500, "jpy")).toBe(500);
  });
});

describe("toStripeForm", () => {
  it("flattens nested objects and arrays into Stripe form keys", () => {
    const form = toStripeForm({
      mode: "payment",
      line_items: [{ quantity: 1, price_data: { currency: "twd" } }],
      metadata: { kind: "credits" },
      skip: null,
      gone: undefined,
    });
    expect(form.get("mode")).toBe("payment");
    expect(form.get("line_items[0][quantity]")).toBe("1");
    expect(form.get("line_items[0][price_data][currency]")).toBe("twd");
    expect(form.get("metadata[kind]")).toBe("credits");
    expect(form.has("skip")).toBe(false);
    expect(form.has("gone")).toBe(false);
  });
});

describe("verifyStripeSignature", () => {
  // Helper: produce a valid Stripe-style signature header for a payload.
  async function sign(payload: string, secret: string, t: number): Promise<string> {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`));
    const hex = Array.from(new Uint8Array(sig))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    return `t=${t},v1=${hex}`;
  }

  it("accepts a valid signature within tolerance", async () => {
    const payload = '{"id":"evt_1"}';
    const secret = "whsec_test";
    const now = 1_700_000_000;
    const header = await sign(payload, secret, now);
    expect(await verifyStripeSignature(payload, header, secret, now)).toBe(true);
  });

  it("rejects a tampered payload", async () => {
    const secret = "whsec_test";
    const now = 1_700_000_000;
    const header = await sign('{"id":"evt_1"}', secret, now);
    expect(await verifyStripeSignature('{"id":"evt_TAMPERED"}', header, secret, now)).toBe(false);
  });

  it("rejects when outside the tolerance window (replay)", async () => {
    const payload = '{"id":"evt_1"}';
    const secret = "whsec_test";
    const signedAt = 1_700_000_000;
    const header = await sign(payload, secret, signedAt);
    // now is 10 minutes later, default tolerance 300s.
    expect(await verifyStripeSignature(payload, header, secret, signedAt + 600)).toBe(false);
  });

  it("rejects a missing signature header", async () => {
    expect(await verifyStripeSignature("{}", null, "whsec_test")).toBe(false);
  });
});

describe("extractTwInvoice", () => {
  it("returns the buyer snapshot for valid tw_invoice metadata", () => {
    const buyer = { invoice_type: "b2c", carrier_type: "3J0002", carrier_id: "/ABC1234" };
    const result = extractTwInvoice({ tw_invoice: JSON.stringify(buyer) });
    expect(result?.invoice_type).toBe("b2c");
    expect(result?.carrier_type).toBe("3J0002");
    expect(result?.carrier_id).toBe("/ABC1234");
  });

  it("returns undefined for missing / malformed / wrong-shape metadata", () => {
    expect(extractTwInvoice(null)).toBeUndefined();
    expect(extractTwInvoice({})).toBeUndefined();
    expect(extractTwInvoice({ tw_invoice: "" })).toBeUndefined();
    expect(extractTwInvoice({ tw_invoice: "{not json" })).toBeUndefined();
    expect(extractTwInvoice({ tw_invoice: JSON.stringify({ invoice_type: "x" }) })).toBeUndefined();
  });
});

describe("getChargeId", () => {
  it("returns the string id or undefined", () => {
    expect(getChargeId({ id: "ch_123" })).toBe("ch_123");
    expect(getChargeId({})).toBeUndefined();
    expect(getChargeId(null)).toBeUndefined();
  });
});

describe("checkout builders use the caller-supplied redirect URLs", () => {
  // Intercept fetch to inspect the form body the builders POST to Stripe.
  const captured: { body: URLSearchParams }[] = [];

  function mockFetch(): void {
    captured.length = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        captured.push({ body: new URLSearchParams(String(init?.body ?? "")) });
        return new Response(JSON.stringify({ id: "cs_test", url: "https://checkout" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const config: StripeConfig = {
    secretKey: "sk_test_pkg",
    webhookSecret: "whsec_test",
  };

  it("createCreditCheckout sends the passed successUrl/cancelUrl and product label verbatim", async () => {
    mockFetch();
    await createCreditCheckout(config, {
      userId: "u1",
      pack: "pack_10",
      credits: 10,
      amount: 500,
      successUrl: "https://host.example.com/done/success?session_id={CHECKOUT_SESSION_ID}",
      cancelUrl: "https://host.example.com/done/cancel",
      productName: "Acme Credits 10",
    });
    const form = captured[0].body;
    expect(form.get("success_url")).toBe(
      "https://host.example.com/done/success?session_id={CHECKOUT_SESSION_ID}",
    );
    expect(form.get("cancel_url")).toBe("https://host.example.com/done/cancel");
    // TWD is a TWO-decimal Stripe currency: NT$500 → 50000 minor units (cents).
    expect(form.get("line_items[0][price_data][unit_amount]")).toBe("50000");
    expect(form.get("line_items[0][price_data][currency]")).toBe("twd");
    expect(form.get("line_items[0][price_data][product_data][name]")).toBe("Acme Credits 10");
    // The package no longer knows any /dashboard/... path nor a GA product label.
    expect(form.get("success_url")).not.toContain("/dashboard/");
    expect(form.get("line_items[0][price_data][product_data][name]")).not.toContain(
      "Guest Autopilot",
    );
  });

  it("createCreditCheckout defaults the product label to a generic string", async () => {
    mockFetch();
    await createCreditCheckout(config, {
      userId: "u1",
      pack: "pack_10",
      credits: 10,
      amount: 500,
      successUrl: "https://host.example.com/s",
      cancelUrl: "https://host.example.com/c",
    });
    const name = captured[0].body.get("line_items[0][price_data][product_data][name]");
    expect(name).toContain("10");
    expect(name).not.toContain("Guest Autopilot");
  });

  it("createSubscriptionCheckout sends the passed successUrl/cancelUrl verbatim", async () => {
    mockFetch();
    await createSubscriptionCheckout(config, {
      userId: "owner-1",
      chapterId: "ch-1",
      plan: "monthly",
      priceId: "price_123",
      successUrl: "https://host.example.com/billing/ok?session_id={CHECKOUT_SESSION_ID}",
      cancelUrl: "https://host.example.com/billing/no",
    });
    const form = captured[0].body;
    expect(form.get("success_url")).toBe(
      "https://host.example.com/billing/ok?session_id={CHECKOUT_SESSION_ID}",
    );
    expect(form.get("cancel_url")).toBe("https://host.example.com/billing/no");
    expect(form.get("success_url")).not.toContain("/dashboard/");
  });

  it("createSubscriptionCheckout embeds period in both session and subscription metadata", async () => {
    mockFetch();
    await createSubscriptionCheckout(config, {
      userId: "owner-1",
      chapterId: "ch-1",
      plan: "chapter_entry",
      period: "annual",
      priceId: "price_entry_annual",
      successUrl: "https://host.example.com/billing/ok",
      cancelUrl: "https://host.example.com/billing/no",
    });
    const form = captured[0].body;
    expect(form.get("line_items[0][price]")).toBe("price_entry_annual");
    expect(form.get("metadata[kind]")).toBe("subscription");
    expect(form.get("metadata[plan]")).toBe("chapter_entry");
    expect(form.get("metadata[period]")).toBe("annual");
    // subscription_data.metadata must carry plan+period so invoice.paid renewals can rebuild context
    expect(form.get("subscription_data[metadata][chapter_id]")).toBe("ch-1");
    expect(form.get("subscription_data[metadata][plan]")).toBe("chapter_entry");
    expect(form.get("subscription_data[metadata][period]")).toBe("annual");
  });

  it("createSubscriptionCheckout omits period metadata when period is not supplied", async () => {
    mockFetch();
    await createSubscriptionCheckout(config, {
      userId: "owner-1",
      chapterId: "ch-1",
      plan: "monthly",
      priceId: "price_123",
      successUrl: "https://host.example.com/billing/ok",
      cancelUrl: "https://host.example.com/billing/no",
    });
    const form = captured[0].body;
    expect(form.has("metadata[period]")).toBe(false);
    expect(form.has("subscription_data[metadata][period]")).toBe(false);
  });
});
