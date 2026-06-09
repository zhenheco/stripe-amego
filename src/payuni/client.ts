import { extractCardLast4, generateCardFingerprint } from "./card-utils";

export interface PayuniConfig {
  merchantId: string;
  hashKey: string;
  hashIv: string;
  isTest?: boolean;
}

export interface PeriodPaymentParams {
  periodAmt: number;
  prodDesc: string;
  periodType: "week" | "month" | "year";
  periodDate: string;
  periodTimes: number;
  firstType: "job" | "build" | "date";
  firstDate?: string;
  firstAmt?: number;
  payerName?: string;
  payerPhone?: string;
  payerEmail?: string;
  returnUrl?: string;
  notifyUrl?: string;
}

export interface PayuniTradeParams {
  orderId: string;
  amount: number;
  itemDesc: string;
  email: string;
  returnUrl: string;
  notifyUrl: string;
  payerName?: string;
  payerPhone?: string;
  expireDate?: string;
}

export interface PayuniPeriodTradeParams {
  orderId: string;
  periodParams: PeriodPaymentParams;
}

export interface PayuniResult {
  success: boolean;
  status: string;
  tradeNo?: string;
  orderId?: string;
  amount?: number;
  paymentType?: string;
  paidAt?: Date;
  errorMessage?: string;
  rawData?: Record<string, string>;
  cardFingerprint?: string;
  cardLast4?: string;
}

export class PayuniError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "PayuniError";
  }
}

const API_BASE_URL = {
  production: "https://api.payuni.com.tw/api/upp",
  test: "https://sandbox-api.payuni.com.tw/api/upp",
};

const PERIOD_API_URL = {
  production: "https://api.payuni.com.tw/api/period/Page",
  test: "https://sandbox-api.payuni.com.tw/api/period/Page",
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const AUTH_TAG_BYTES = 16;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) {
    throw new Error("invalid hex string");
  }

  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    const chunk = bytes.subarray(i, i + 0x8000);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const totalLength = parts.reduce((sum, part) => sum + part.length, 0);
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

async function importAesKey(hashKey: string, usages: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    textEncoder.encode(hashKey.trim()),
    { name: "AES-GCM" },
    false,
    usages,
  );
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(input));
  return bytesToHex(new Uint8Array(digest));
}

export async function encrypt(
  data: Record<string, string | number>,
  hashKey: string,
  hashIv: string,
): Promise<string> {
  const queryString = Object.entries(data)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join("&");

  const key = await importAesKey(hashKey, ["encrypt"]);
  const encryptedWithTag = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: textEncoder.encode(hashIv.trim()), tagLength: 128 },
      key,
      textEncoder.encode(queryString),
    ),
  );

  const encryptedData = encryptedWithTag.slice(0, -AUTH_TAG_BYTES);
  const authTag = encryptedWithTag.slice(-AUTH_TAG_BYTES);
  const combined = `${bytesToBase64(encryptedData)}:::${bytesToBase64(authTag)}`;

  return bytesToHex(textEncoder.encode(combined));
}

export async function decrypt(
  encryptedStr: string,
  hashKey: string,
  hashIv: string,
): Promise<Record<string, string>> {
  try {
    const combined = textDecoder.decode(hexToBytes(encryptedStr));
    const separatorIndex = combined.indexOf(":::");
    if (separatorIndex === -1) {
      throw new PayuniError("DECRYPT_FAILED", "無效的加密資料格式：缺少分隔符");
    }

    const encryptedData = base64ToBytes(combined.slice(0, separatorIndex));
    const authTag = base64ToBytes(combined.slice(separatorIndex + 3));
    const encryptedWithTag = concatBytes(encryptedData, authTag);
    const key = await importAesKey(hashKey, ["decrypt"]);
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: textEncoder.encode(hashIv.trim()), tagLength: 128 },
      key,
      toArrayBuffer(encryptedWithTag),
    );

    const result: Record<string, string> = {};
    const params = new URLSearchParams(textDecoder.decode(decrypted));
    params.forEach((value, keyName) => {
      result[keyName] = value;
    });
    return result;
  } catch (error) {
    if (error instanceof PayuniError) {
      throw error;
    }
    throw new PayuniError(
      "DECRYPT_FAILED",
      `解密失敗：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function generateHash(
  encryptStr: string,
  hashKey: string,
  hashIv: string,
): Promise<string> {
  return (await sha256Hex(hashKey + encryptStr + hashIv)).toUpperCase();
}

export async function verifyHash(
  encryptStr: string,
  hash: string,
  hashKey: string,
  hashIv: string,
): Promise<boolean> {
  const expectedHash = await generateHash(encryptStr, hashKey, hashIv);
  return timingSafeEqual(expectedHash, hash);
}

function timingSafeEqual(a: string, b: string): boolean {
  const maxLength = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;

  for (let i = 0; i < maxLength; i += 1) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }

  return diff === 0;
}

export function buildTradeParams(
  params: PayuniTradeParams,
  config: PayuniConfig,
): Record<string, string | number> {
  const result: Record<string, string | number> = {
    MerID: config.merchantId,
    Version: "1.0",
    MerTradeNo: params.orderId,
    TradeAmt: params.amount,
    ProdDesc: params.itemDesc,
    UsrMail: params.email,
    ReturnURL: params.returnUrl,
    NotifyURL: params.notifyUrl,
    Timestamp: Math.floor(Date.now() / 1000),
    Lang: "zh-tw",
  };

  if (params.payerName) {
    result.PayerName = params.payerName;
  }
  if (params.payerPhone) {
    result.PayerPhone = params.payerPhone;
  }
  if (params.expireDate) {
    result.ExpireDate = params.expireDate;
  }

  return result;
}

export function buildPeriodTradeParams(
  params: PayuniPeriodTradeParams,
  config: PayuniConfig,
): Record<string, string | number> {
  const p = params.periodParams;
  const result: Record<string, string | number> = {
    MerID: config.merchantId,
    MerTradeNo: params.orderId,
    PeriodAmt: p.periodAmt,
    ProdDesc: p.prodDesc,
    PeriodType: p.periodType,
    PeriodDate: p.periodDate,
    PeriodTimes: p.periodTimes,
    FType: p.firstType,
  };

  if (p.firstType === "date" && p.firstDate) {
    result.FDate = p.firstDate;
  }
  if (p.firstAmt !== undefined) {
    result.FAmt = p.firstAmt;
  }
  if (p.payerName) {
    result.PayerName = p.payerName;
  }
  if (p.payerPhone) {
    result.PayerPhone = p.payerPhone;
  }
  if (p.payerEmail) {
    result.PayerEmail = p.payerEmail;
  }
  if (p.returnUrl) {
    result.ReturnURL = p.returnUrl;
  }
  if (p.notifyUrl) {
    result.NotifyURL = p.notifyUrl;
  }

  return result;
}

export function getApiUrl(config: PayuniConfig): string {
  return config.isTest ? API_BASE_URL.test : API_BASE_URL.production;
}

export function getPeriodApiUrl(config: PayuniConfig): string {
  return config.isTest ? PERIOD_API_URL.test : PERIOD_API_URL.production;
}

export async function parseResult(rawResult: Record<string, string>): Promise<PayuniResult> {
  const status = rawResult.Status || "UNKNOWN";
  const success = status === "SUCCESS";
  const result: PayuniResult = {
    success,
    status,
    rawData: rawResult,
  };

  if (rawResult.TradeNo) {
    result.tradeNo = rawResult.TradeNo;
  }
  if (rawResult.MerTradeNo) {
    result.orderId = rawResult.MerTradeNo;
  }
  if (rawResult.Amt) {
    const amt = Number.parseInt(rawResult.Amt, 10);
    if (!Number.isNaN(amt)) {
      result.amount = amt;
    }
  }
  if (rawResult.PaymentType) {
    result.paymentType = rawResult.PaymentType;
  }
  if (rawResult.PayTime) {
    const paidAt = parsePayTime(rawResult.PayTime);
    if (paidAt) {
      result.paidAt = paidAt;
    }
  }

  const cardFingerprint = await generateCardFingerprint(
    rawResult.Card6No,
    rawResult.Card4No,
    rawResult.CardNo,
  );
  if (cardFingerprint) {
    result.cardFingerprint = cardFingerprint;
  }

  const cardLast4 = extractCardLast4(rawResult.Card4No, rawResult.CardNo);
  if (cardLast4) {
    result.cardLast4 = cardLast4;
  }

  if (!success) {
    const errorParts: string[] = [];
    if (rawResult.ResCode) {
      errorParts.push(`[${rawResult.ResCode}]`);
    }
    if (rawResult.ResCodeMsg) {
      errorParts.push(rawResult.ResCodeMsg);
    }
    if (rawResult.Message && rawResult.Message !== rawResult.ResCodeMsg) {
      errorParts.push(rawResult.Message);
    }

    result.errorMessage =
      errorParts.length > 0 ? errorParts.join(" ") : "付款失敗（無詳細錯誤訊息）";
  }

  return result;
}

function parsePayTime(payTime: string): Date | undefined {
  if (!payTime) {
    return undefined;
  }

  try {
    const normalized = payTime.replace(/\//g, "-");
    const date = new Date(normalized);
    return Number.isNaN(date.getTime()) ? undefined : date;
  } catch {
    return undefined;
  }
}

export async function createEncryptedRequest(
  params: PayuniTradeParams,
  config: PayuniConfig,
): Promise<{ EncryptInfo: string; HashInfo: string }> {
  const tradeParams = buildTradeParams(params, config);
  const encryptInfo = await encrypt(tradeParams, config.hashKey, config.hashIv);
  const hashInfo = await generateHash(encryptInfo, config.hashKey, config.hashIv);

  return {
    EncryptInfo: encryptInfo,
    HashInfo: hashInfo,
  };
}

export async function processResult(
  encryptInfo: string,
  hashInfo: string,
  config: PayuniConfig,
): Promise<PayuniResult> {
  if (!(await verifyHash(encryptInfo, hashInfo, config.hashKey, config.hashIv))) {
    throw new PayuniError("INVALID_SIGNATURE", "簽名驗證失敗");
  }

  const decrypted = await decrypt(encryptInfo, config.hashKey, config.hashIv);
  return parseResult(decrypted);
}
