// PaymentConfig：把 host 的 STRIPE_*/AMEGO_* env 映射成注入用的 config。
// secret 缺時回 null（graceful placeholder），對齊 fulfillment 的 placeholder 流程。

import type { AmegoConfig } from "./amego/types";
import type { StripeConfig } from "./stripe/client";

const DEFAULT_AMEGO_ENDPOINT = "https://invoice-api.amego.tw";

/** fromEnv 接受的 env 形狀（只取付款相關欄位；與 GuestApiEnv 解耦）。 */
export interface PaymentEnv {
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  APP_BASE_URL?: string;
  BETTER_AUTH_URL?: string;
  AMEGO_APP_KEY?: string;
  AMEGO_MERCHANT_ID?: string;
  AMEGO_ENDPOINT?: string;
}

/**
 * 統一付款設定：stripe + amego 兩段，缺 key 的那段為 null（placeholder）。
 * 呼叫端據 null 短路（checkout 回退、fulfillment 留 pending），不丟錯。
 */
export interface PaymentConfig {
  stripe: StripeConfig | null;
  amego: AmegoConfig | null;
}

/** 由 env 解出 Stripe 設定；缺 secretKey / webhookSecret 任一則回 null。 */
export function stripeConfigFromEnv(env: PaymentEnv): StripeConfig | null {
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET) return null;
  return {
    secretKey: env.STRIPE_SECRET_KEY,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
    // host 決定自己的 fallback host；套件不烘任何專案網址。無 env 時留 undefined。
    baseUrl: env.APP_BASE_URL ?? env.BETTER_AUTH_URL,
  };
}

/** 由 env 解出 Amego 設定；缺 appKey / merchantId 任一則回 null（endpoint 缺省走預設 host）。 */
export function amegoConfigFromEnv(env: PaymentEnv): AmegoConfig | null {
  if (!env.AMEGO_APP_KEY || !env.AMEGO_MERCHANT_ID) return null;
  return {
    appKey: env.AMEGO_APP_KEY,
    merchantId: env.AMEGO_MERCHANT_ID,
    endpoint: (env.AMEGO_ENDPOINT ?? DEFAULT_AMEGO_ENDPOINT).replace(/\/+$/, ""),
  };
}

/** 一次解出 stripe + amego 兩段設定。 */
export function fromEnv(env: PaymentEnv): PaymentConfig {
  return {
    stripe: stripeConfigFromEnv(env),
    amego: amegoConfigFromEnv(env),
  };
}
