// Stripe 整合（Cloudflare Workers 友善：直接打 REST API + Web Crypto 驗簽，不依賴 Node SDK）。
//
// 收款主體為海外公司時使用。未設定 secretKey 時，呼叫端應回退為 placeholder。
//
// DI 重構：不再讀 GuestApiEnv；改注入 StripeConfig {secretKey, webhookSecret, priceIds?, baseUrl}。

import { z } from "zod";
import type { AmegoBuyer } from "../amego/types";

/**
 * Stripe 設定（由 host 注入；secret 不落地 log）。
 * priceIds 可選，方便呼叫端依方案查 recurring price id；createSubscriptionCheckout 仍直接收 priceId。
 */
export interface StripeConfig {
  secretKey: string;
  webhookSecret: string;
  priceIds?: Record<string, string>;
  /**
   * 站台網址（host 負責計算 fallback 鏈）。套件本身不再用它組 redirect path——
   * checkout success/cancel URL 由呼叫端透過 opts.successUrl / opts.cancelUrl 完整傳入。
   * 留作 host 方便讀取，套件不依賴；無 env 時為 undefined。
   */
  baseUrl?: string;
}

/**
 * tw_invoice metadata 的解析守門 schema。只校驗 buyer 快照的形狀（discriminator
 * invoice_type + 選用欄位型別），讓 extractTwInvoice 不必盲信 `as AmegoBuyer`。
 */
const twInvoiceBuyerSchema = z.object({
  invoice_type: z.enum(["b2c", "b2b"]),
  buyer_name: z.string().optional(),
  buyer_tax_id: z.string().optional(),
  buyer_email: z.string().optional(),
  carrier_type: z.enum(["3J0002", "CQ0001"]).nullish(),
  carrier_id: z.string().optional(),
  npoban: z.string().optional(),
});

const STRIPE_API = "https://api.stripe.com/v1";

/**
 * Stripe 的零小數（zero-decimal）幣別：minor unit == major unit（無 ×100）。
 * 其餘幣別（含 TWD、USD）為兩位小數，1 單位 = 100 minor units（分）。
 * 來源：https://docs.stripe.com/currencies#zero-decimal — TWD 不在此清單。
 */
export const STRIPE_ZERO_DECIMAL = new Set([
  "bif",
  "clp",
  "djf",
  "gnf",
  "jpy",
  "kmf",
  "krw",
  "mga",
  "pyg",
  "rwf",
  "ugx",
  "vnd",
  "vuv",
  "xaf",
  "xof",
  "xpf",
]);

/**
 * 把「顯示金額」（major，例如 NT$500）換成 Stripe 期望的 minor unit。
 * 兩位小數幣別 ×100（500 → 50000）；零小數幣別 ×1（¥500 → 500）。
 */
export function stripeMajorToMinor(amountMajor: number, currency: string): number {
  const factor = STRIPE_ZERO_DECIMAL.has(currency.toLowerCase()) ? 1 : 100;
  return Math.round(amountMajor * factor);
}

/**
 * 把 Stripe minor unit 換回「顯示金額」（major，整數 NT$）。
 * 兩位小數幣別 ÷100（50000 → 500）；零小數幣別 ÷1（500 → 500）。
 */
export function stripeMinorToMajor(amountMinor: number, currency = "twd"): number {
  const factor = STRIPE_ZERO_DECIMAL.has(currency.toLowerCase()) ? 1 : 100;
  return Math.round(amountMinor / factor);
}

/**
 * 把 Amego 買受人快照序列化進 Stripe metadata（key tw_invoice）。
 * Stripe metadata 單一 value 上限 500 字元，buyer 快照本就精簡，足夠容納。
 */
function twInvoiceMetadata(buyer?: AmegoBuyer): { tw_invoice: string } | Record<string, never> {
  return buyer ? { tw_invoice: JSON.stringify(buyer) } : {};
}

/** 把巢狀物件展平成 Stripe 期望的 application/x-www-form-urlencoded 參數。 */
export function toStripeForm(
  obj: Record<string, unknown>,
  prefix = "",
  out: URLSearchParams = new URLSearchParams(),
): URLSearchParams {
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    const field = prefix ? `${prefix}[${key}]` : key;
    if (Array.isArray(value)) {
      value.forEach((item, i) => {
        if (item !== null && typeof item === "object") {
          toStripeForm(item as Record<string, unknown>, `${field}[${i}]`, out);
        } else {
          out.append(`${field}[${i}]`, String(item));
        }
      });
    } else if (typeof value === "object") {
      toStripeForm(value as Record<string, unknown>, field, out);
    } else {
      out.append(field, String(value));
    }
  }
  return out;
}

export interface StripeCheckoutSession {
  id: string;
  url: string | null;
}

async function stripePost(
  config: StripeConfig,
  path: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${STRIPE_API}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: toStripeForm(body).toString(),
  });
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    const err = json.error as { message?: string } | undefined;
    throw new Error(`stripe ${path} failed (${res.status}): ${err?.message ?? "unknown"}`);
  }
  return json;
}

/**
 * 建立一次性付款的 Checkout Session（用於購買點數）。
 * metadata 會在 webhook 回來時用於入帳。
 *
 * redirect URL 由呼叫端完整傳入（successUrl 可帶 `{CHECKOUT_SESSION_ID}` placeholder）；
 * 套件不知道任何 host 路徑。productName 為發票/收據顯示用的人類標籤，缺省走通用字串。
 */
export async function createCreditCheckout(
  config: StripeConfig,
  opts: {
    userId: string;
    pack: string;
    credits: number;
    amount: number;
    currency?: string;
    buyer?: AmegoBuyer;
    successUrl: string;
    cancelUrl: string;
    productName?: string;
  },
): Promise<StripeCheckoutSession> {
  const currency = (opts.currency ?? "twd").toLowerCase();
  const twInvoice = twInvoiceMetadata(opts.buyer);
  const session = await stripePost(config, "/checkout/sessions", {
    mode: "payment",
    success_url: opts.successUrl,
    cancel_url: opts.cancelUrl,
    client_reference_id: opts.userId,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency,
          unit_amount: stripeMajorToMinor(opts.amount, currency),
          product_data: { name: opts.productName ?? `Credits ${opts.credits}` },
        },
      },
    ],
    metadata: {
      kind: "credits",
      user_id: opts.userId,
      pack: opts.pack,
      credits: opts.credits,
      ...twInvoice,
    },
    // 同步寫進 payment_intent.metadata，讓 charge.refunded 能反查 buyer 開折讓單。
    payment_intent_data: {
      metadata: { ...twInvoice },
    },
  });
  return { id: String(session.id), url: (session.url as string) ?? null };
}

/**
 * 建立訂閱的 Checkout Session（用於分會訂閱）。需先在 Stripe 設定 recurring price。
 *
 * redirect URL 由呼叫端完整傳入（successUrl 可帶 `{CHECKOUT_SESSION_ID}` placeholder）；
 * 套件不知道任何 host 路徑。
 */
export async function createSubscriptionCheckout(
  config: StripeConfig,
  opts: {
    userId: string;
    chapterId: string;
    /** 方案識別碼（host-defined，例如 Option B 的 individual/chapter_entry/chapter_pro）。 */
    plan: string;
    /** 計費週期（monthly/annual）。提供時寫進兩處 metadata，供 invoice.paid 續訂重建。 */
    period?: string;
    priceId: string;
    buyer?: AmegoBuyer;
    successUrl: string;
    cancelUrl: string;
  },
): Promise<StripeCheckoutSession> {
  const twInvoice = twInvoiceMetadata(opts.buyer);
  // period 為選填：未提供時不寫入 key（避免 'undefined' 字串污染 metadata）。
  const periodMeta = opts.period ? { period: opts.period } : {};
  const session = await stripePost(config, "/checkout/sessions", {
    mode: "subscription",
    success_url: opts.successUrl,
    cancel_url: opts.cancelUrl,
    client_reference_id: opts.userId,
    line_items: [{ price: opts.priceId, quantity: 1 }],
    metadata: {
      kind: "subscription",
      user_id: opts.userId,
      chapter_id: opts.chapterId,
      plan: opts.plan,
      ...periodMeta,
      ...twInvoice,
    },
    // buyer + plan + period 同步進 subscription.metadata，讓 invoice.paid 續訂時可重建 buyer/方案開發票。
    subscription_data: {
      metadata: { chapter_id: opts.chapterId, plan: opts.plan, ...periodMeta, ...twInvoice },
    },
  });
  return { id: String(session.id), url: (session.url as string) ?? null };
}

// ── Webhook metadata / id 解析輔助 ──────────────────────────────────────────

/**
 * 從 Stripe 物件的 metadata 取回 tw_invoice 買受人快照。
 * 找不到 / JSON 解析失敗 / 形狀不符 schema 時回 undefined
 *（不丟錯：發票流程容忍缺值，留 pending）。
 */
export function extractTwInvoice(
  metadata: Record<string, unknown> | null | undefined,
): AmegoBuyer | undefined {
  const raw = metadata?.tw_invoice;
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const result = twInvoiceBuyerSchema.safeParse(parsed);
  return result.success ? (result.data as AmegoBuyer) : undefined;
}

/** 從事件物件取 charge id（charge.refunded / payment_intent 物件用）。 */
export function getChargeId(obj: Record<string, unknown> | null | undefined): string | undefined {
  const id = obj?.id;
  return typeof id === "string" ? id : undefined;
}

// ── Webhook 簽章驗證（Stripe 的 t=...,v1=... 格式，HMAC-SHA256）──────────────

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * 驗證 Stripe webhook 簽章。回傳 true 代表 payload 未被竄改且在容許時間內。
 * @param toleranceSeconds 時間容許範圍（預設 5 分鐘），防重放。
 */
export async function verifyStripeSignature(
  payload: string,
  sigHeader: string | null,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  toleranceSeconds = 300,
): Promise<boolean> {
  if (!sigHeader) return false;
  const parts = Object.fromEntries(
    sigHeader.split(",").map((kv) => {
      const idx = kv.indexOf("=");
      return [kv.slice(0, idx).trim(), kv.slice(idx + 1).trim()];
    }),
  ) as Record<string, string>;

  const t = parts.t;
  const v1 = parts.v1;
  if (!t || !v1) return false;
  if (Math.abs(nowSeconds - Number(t)) > toleranceSeconds) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`));
  return timingSafeEqual(toHex(sig), v1);
}
