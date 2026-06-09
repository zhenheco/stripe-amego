import { describe, it, expect } from "vitest";
import { fromEnv, amegoConfigFromEnv, stripeConfigFromEnv } from "./config";

describe("amegoConfigFromEnv", () => {
  it("returns null when AMEGO_APP_KEY / AMEGO_MERCHANT_ID are absent", () => {
    expect(amegoConfigFromEnv({})).toBeNull();
    expect(amegoConfigFromEnv({ AMEGO_APP_KEY: "k" })).toBeNull();
    expect(amegoConfigFromEnv({ AMEGO_MERCHANT_ID: "111" })).toBeNull();
  });

  it("returns merchantId/appKey and defaults the endpoint when absent", () => {
    const cfg = amegoConfigFromEnv({ AMEGO_APP_KEY: "k", AMEGO_MERCHANT_ID: "111" });
    expect(cfg).not.toBeNull();
    expect(cfg!.merchantId).toBe("111");
    expect(cfg!.appKey).toBe("k");
    expect(cfg!.endpoint).toBe("https://invoice-api.amego.tw");
  });

  it("honours AMEGO_ENDPOINT override and strips trailing slash", () => {
    const cfg = amegoConfigFromEnv({
      AMEGO_APP_KEY: "k",
      AMEGO_MERCHANT_ID: "111",
      AMEGO_ENDPOINT: "https://staging.amego.tw/",
    });
    expect(cfg!.endpoint).toBe("https://staging.amego.tw");
  });
});

describe("stripeConfigFromEnv", () => {
  it("returns null when secretKey / webhookSecret missing", () => {
    expect(stripeConfigFromEnv({})).toBeNull();
    expect(stripeConfigFromEnv({ STRIPE_SECRET_KEY: "sk" })).toBeNull();
    expect(stripeConfigFromEnv({ STRIPE_WEBHOOK_SECRET: "whsec" })).toBeNull();
  });

  it("maps secrets and base url without deriving project price ids", () => {
    const env = {
      STRIPE_SECRET_KEY: "sk_test",
      STRIPE_WEBHOOK_SECRET: "whsec_test",
      STRIPE_PRICE_MONTHLY: "price_m",
      STRIPE_PRICE_HALF_YEAR: "price_h",
      APP_BASE_URL: "https://app.example.com",
    };
    const cfg = stripeConfigFromEnv(env);
    expect(cfg!.secretKey).toBe("sk_test");
    expect(cfg!.webhookSecret).toBe("whsec_test");
    expect(cfg!.priceIds).toBeUndefined();
    expect(cfg!.baseUrl).toBe("https://app.example.com");
  });

  it("falls back to BETTER_AUTH_URL for baseUrl", () => {
    const fallback = stripeConfigFromEnv({
      STRIPE_SECRET_KEY: "sk_test",
      STRIPE_WEBHOOK_SECRET: "whsec_test",
      BETTER_AUTH_URL: "https://auth.example.com",
    });
    expect(fallback!.baseUrl).toBe("https://auth.example.com");
    expect(fallback!.priceIds).toBeUndefined();
  });

  it("leaves baseUrl undefined when neither APP_BASE_URL nor BETTER_AUTH_URL is set (no project host baked in)", () => {
    const cfg = stripeConfigFromEnv({
      STRIPE_SECRET_KEY: "sk_test",
      STRIPE_WEBHOOK_SECRET: "whsec_test",
    });
    expect(cfg!.baseUrl).toBeUndefined();
  });
});

describe("fromEnv", () => {
  it("returns both null when no keys present (graceful placeholder)", () => {
    expect(fromEnv({})).toEqual({ stripe: null, amego: null });
  });

  it("returns both configs when all keys present", () => {
    const cfg = fromEnv({
      STRIPE_SECRET_KEY: "sk_test",
      STRIPE_WEBHOOK_SECRET: "whsec_test",
      AMEGO_APP_KEY: "k",
      AMEGO_MERCHANT_ID: "111",
    });
    expect(cfg.stripe).not.toBeNull();
    expect(cfg.amego).not.toBeNull();
  });
});
