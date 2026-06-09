import { describe, it, expect } from "vitest";
import {
  encrypt,
  decrypt,
  generateHash,
  verifyHash,
  buildTradeParams,
  buildPeriodTradeParams,
  getApiUrl,
  getPeriodApiUrl,
  parseResult,
  createEncryptedRequest,
  processResult,
  PayuniError,
  type PayuniConfig,
  type PayuniTradeParams,
  type PayuniPeriodTradeParams,
} from "./client";
import { generateCardFingerprint, extractCardLast4 } from "./card-utils";

const TEST_HASH_KEY = "12345678901234567890123456789012";
const TEST_HASH_IV = "1234567890123456";
const TEST_MERCHANT_ID = "TEST_MERCHANT";

const NODE_CRYPTO_VECTOR_DATA = {
  MerID: TEST_MERCHANT_ID,
  Version: "1.0",
  MerTradeNo: "ORDER-001",
  TradeAmt: 1000,
  ProdDesc: "測試商品",
  UsrMail: "test@example.com",
  ReturnURL: "https://example.com/callback",
  NotifyURL: "https://example.com/webhook",
  Timestamp: 1700000000,
  Lang: "zh-tw",
};

const NODE_CRYPTO_ENCRYPTED_HEX =
  "47396636346f66735343436e38637170312b5043783832502b4b627a756145507a69564a614a473331454f647a4964777a346554465174326d353851437878554e4c5359556269767132302b34443256494643306e2b4559717878517a6d36792f354763482f614b43384b2f546f6d567a4c424c5669444c312b595154764a315a51344c705044436f4d355a323854722f776e2b38564c76794c45662f6d655a6b4d63334a726453554e5a75687033627132452f3133657775653557344d57426632695762505a47584a354e6674464d6b396b6f6b304c6b716d2f52684d4d4a514d67397176776a3769565a31304f362f535136476d74593451395a4763445657504b362f77304862314536766c305a7445316e6a7542626b3434634c6a5a71563531566a2b52576d78337243415145656453674a6a70794e3642694c4b4e37584e50793354555030383433486d66693872734f473048363568632f446963623a3a3a79346b6a4c674f5039526264544530767757776148413d3d";

const NODE_CRYPTO_HASH_VECTOR =
  "B4306FE46CAA143C75BF4DA44A976B1F0A94BBA1EFC178AA1D507074E4B9CE1E";

const NODE_CRYPTO_CARD_FINGERPRINT =
  "06163e56bdc823f67d4452bd96ecb872780edea54ccc13d7207c79635a4dfe60";

const testConfig: PayuniConfig = {
  merchantId: TEST_MERCHANT_ID,
  hashKey: TEST_HASH_KEY,
  hashIv: TEST_HASH_IV,
  isTest: true,
};

describe("PAYUNi Web Crypto byte equivalence", () => {
  it("encrypt() matches the original Node crypto AES-256-GCM byte layout", async () => {
    await expect(encrypt(NODE_CRYPTO_VECTOR_DATA, TEST_HASH_KEY, TEST_HASH_IV)).resolves.toBe(
      NODE_CRYPTO_ENCRYPTED_HEX,
    );
  });

  it("generateHash() matches the original Node crypto SHA-256 uppercase hex", async () => {
    await expect(generateHash("test_encrypted_string", TEST_HASH_KEY, TEST_HASH_IV)).resolves.toBe(
      NODE_CRYPTO_HASH_VECTOR,
    );
  });

  it("generateCardFingerprint() matches the original Node SHA-256 lowercase hex", async () => {
    await expect(generateCardFingerprint("400022", "1234")).resolves.toBe(
      NODE_CRYPTO_CARD_FINGERPRINT,
    );
  });
});

describe("PAYUNi encryption", () => {
  it("encrypts trade data as a PAYUNi hex string containing the encoded separator", async () => {
    const encrypted = await encrypt(
      {
        MerID: TEST_MERCHANT_ID,
        Amt: 1000,
        TradeNo: "TEST-ORDER-001",
      },
      TEST_HASH_KEY,
      TEST_HASH_IV,
    );

    expect(encrypted).toMatch(/^[0-9a-f]+$/i);
    expect(encrypted).toContain("3a3a3a");
  });

  it("produces data that decrypts back to URL-encoded fields", async () => {
    const originalData = {
      MerID: TEST_MERCHANT_ID,
      Amt: 500,
      ItemDesc: "測試商品",
    };

    const encrypted = await encrypt(originalData, TEST_HASH_KEY, TEST_HASH_IV);
    const decrypted = await decrypt(encrypted, TEST_HASH_KEY, TEST_HASH_IV);

    expect(decrypted.MerID).toBe(originalData.MerID);
    expect(decrypted.Amt).toBe(String(originalData.Amt));
    expect(decrypted.ItemDesc).toBe(originalData.ItemDesc);
  });

  it("handles Chinese content", async () => {
    const data = {
      MerID: TEST_MERCHANT_ID,
      ItemDesc: "這是一個測試商品描述",
      PayerName: "王小明",
    };

    const encrypted = await encrypt(data, TEST_HASH_KEY, TEST_HASH_IV);
    const decrypted = await decrypt(encrypted, TEST_HASH_KEY, TEST_HASH_IV);

    expect(decrypted.ItemDesc).toBe(data.ItemDesc);
    expect(decrypted.PayerName).toBe(data.PayerName);
  });

  it("handles special characters", async () => {
    const data = {
      MerID: TEST_MERCHANT_ID,
      ItemDesc: "Item & Description <test>",
    };

    const encrypted = await encrypt(data, TEST_HASH_KEY, TEST_HASH_IV);
    const decrypted = await decrypt(encrypted, TEST_HASH_KEY, TEST_HASH_IV);

    expect(decrypted.ItemDesc).toBe(data.ItemDesc);
  });
});

describe("PAYUNi decrypt()", () => {
  it("decrypts trade results", async () => {
    const originalData = {
      Status: "SUCCESS",
      TradeNo: "20241222123456",
      MerTradeNo: "TEST-ORDER-001",
      Amt: "1000",
    };

    const encrypted = await encrypt(originalData, TEST_HASH_KEY, TEST_HASH_IV);
    const decrypted = await decrypt(encrypted, TEST_HASH_KEY, TEST_HASH_IV);

    expect(decrypted.Status).toBe(originalData.Status);
    expect(decrypted.TradeNo).toBe(originalData.TradeNo);
    expect(decrypted.MerTradeNo).toBe(originalData.MerTradeNo);
    expect(decrypted.Amt).toBe(originalData.Amt);
  });

  it("throws PayuniError for invalid encrypted data", async () => {
    await expect(decrypt("invalid_encrypted_string", TEST_HASH_KEY, TEST_HASH_IV)).rejects.toThrow(
      PayuniError,
    );
  });

  it("throws PayuniError for a wrong key", async () => {
    const encrypted = await encrypt({ MerID: TEST_MERCHANT_ID }, TEST_HASH_KEY, TEST_HASH_IV);
    const wrongKey = "00000000000000000000000000000000";

    await expect(decrypt(encrypted, wrongKey, TEST_HASH_IV)).rejects.toThrow(PayuniError);
  });

  it("throws PayuniError for tampered auth tag data", async () => {
    const encrypted = await encrypt({ MerID: TEST_MERCHANT_ID }, TEST_HASH_KEY, TEST_HASH_IV);
    const separatorHex = "3a3a3a";
    const separatorIndex = encrypted.indexOf(separatorHex);
    const tampered =
      separatorIndex > 0
        ? `${encrypted.slice(0, separatorIndex + separatorHex.length + 2)}ff${encrypted.slice(
            separatorIndex + separatorHex.length + 4,
          )}`
        : "completely_invalid_data";

    await expect(decrypt(tampered, TEST_HASH_KEY, TEST_HASH_IV)).rejects.toThrow(PayuniError);
  });
});

describe("PAYUNi hash", () => {
  it("generates a 64-character uppercase hex hash", async () => {
    const hash = await generateHash("test_encrypted_string", TEST_HASH_KEY, TEST_HASH_IV);

    expect(hash).toMatch(/^[0-9A-F]{64}$/);
  });

  it("generates the same hash for the same input", async () => {
    const hash1 = await generateHash("consistent_test", TEST_HASH_KEY, TEST_HASH_IV);
    const hash2 = await generateHash("consistent_test", TEST_HASH_KEY, TEST_HASH_IV);

    expect(hash1).toBe(hash2);
  });

  it("generates different hashes for different inputs", async () => {
    const hash1 = await generateHash("input1", TEST_HASH_KEY, TEST_HASH_IV);
    const hash2 = await generateHash("input2", TEST_HASH_KEY, TEST_HASH_IV);

    expect(hash1).not.toBe(hash2);
  });

  it("verifies correct hashes", async () => {
    const encryptStr = "verify_test";
    const hash = await generateHash(encryptStr, TEST_HASH_KEY, TEST_HASH_IV);

    await expect(verifyHash(encryptStr, hash, TEST_HASH_KEY, TEST_HASH_IV)).resolves.toBe(true);
  });

  it("rejects wrong hashes", async () => {
    await expect(
      verifyHash("verify_test", "WRONG_HASH_VALUE", TEST_HASH_KEY, TEST_HASH_IV),
    ).resolves.toBe(false);
  });

  it("rejects same-length modified hashes", async () => {
    const encryptStr = "timing_safe_test";
    const hash = await generateHash(encryptStr, TEST_HASH_KEY, TEST_HASH_IV);
    const similarHash = hash.slice(0, -1) + (hash.slice(-1) === "A" ? "B" : "A");

    await expect(verifyHash(encryptStr, similarHash, TEST_HASH_KEY, TEST_HASH_IV)).resolves.toBe(
      false,
    );
  });
});

describe("PAYUNi trade params", () => {
  it("builds one-time payment params", () => {
    const params: PayuniTradeParams = {
      orderId: "ORDER-001",
      amount: 1000,
      itemDesc: "測試商品",
      email: "test@example.com",
      returnUrl: "https://example.com/callback",
      notifyUrl: "https://example.com/webhook",
    };

    const result = buildTradeParams(params, testConfig);

    expect(result.MerID).toBe(TEST_MERCHANT_ID);
    expect(result.MerTradeNo).toBe(params.orderId);
    expect(result.TradeAmt).toBe(params.amount);
    expect(result.ProdDesc).toBe(params.itemDesc);
    expect(result.UsrMail).toBe(params.email);
    expect(result.ReturnURL).toBe(params.returnUrl);
    expect(result.NotifyURL).toBe(params.notifyUrl);
    expect(result.Version).toBe("1.0");
    expect(result.Lang).toBe("zh-tw");
    expect(result.Timestamp).toBeDefined();
  });

  it("includes a current timestamp", () => {
    const params: PayuniTradeParams = {
      orderId: "ORDER-001",
      amount: 1000,
      itemDesc: "測試商品",
      email: "test@example.com",
      returnUrl: "https://example.com/callback",
      notifyUrl: "https://example.com/webhook",
    };

    const before = Math.floor(Date.now() / 1000);
    const result = buildTradeParams(params, testConfig);
    const after = Math.floor(Date.now() / 1000);

    expect(result.Timestamp).toBeGreaterThanOrEqual(before);
    expect(result.Timestamp).toBeLessThanOrEqual(after);
  });

  it("supports period payment params", () => {
    const params: PayuniPeriodTradeParams = {
      orderId: "PERIOD-001",
      periodParams: {
        periodAmt: 500,
        prodDesc: "月費訂閱",
        periodType: "month",
        periodDate: "15",
        periodTimes: 12,
        firstType: "date",
        firstDate: "2025-01-01",
      },
    };

    const result = buildPeriodTradeParams(params, testConfig);

    expect(result.PeriodType).toBe("month");
    expect(result.PeriodAmt).toBe(500);
    expect(result.PeriodTimes).toBe(12);
    expect(result.FDate).toBe("2025-01-01");
  });

  it("includes optional payer and expiration params", () => {
    const params: PayuniTradeParams = {
      orderId: "ORDER-001",
      amount: 1000,
      itemDesc: "測試商品",
      email: "test@example.com",
      returnUrl: "https://example.com/callback",
      notifyUrl: "https://example.com/webhook",
      payerName: "王小明",
      payerPhone: "0912345678",
      expireDate: "2025-12-31",
    };

    const result = buildTradeParams(params, testConfig);

    expect(result.PayerName).toBe(params.payerName);
    expect(result.PayerPhone).toBe(params.payerPhone);
    expect(result.ExpireDate).toBe(params.expireDate);
  });

  it("selects test and production API URLs", () => {
    expect(getApiUrl({ ...testConfig, isTest: true })).toBe(
      "https://sandbox-api.payuni.com.tw/api/upp",
    );
    expect(getApiUrl({ ...testConfig, isTest: false })).toBe("https://api.payuni.com.tw/api/upp");
    expect(getPeriodApiUrl({ ...testConfig, isTest: true })).toBe(
      "https://sandbox-api.payuni.com.tw/api/period/Page",
    );
    expect(getPeriodApiUrl({ ...testConfig, isTest: false })).toBe(
      "https://api.payuni.com.tw/api/period/Page",
    );
  });
});

describe("PAYUNi result parsing", () => {
  it("parses successful payment results", async () => {
    const rawResult = {
      Status: "SUCCESS",
      Message: "交易成功",
      TradeNo: "20241222123456",
      MerTradeNo: "ORDER-001",
      Amt: "1000",
      PayTime: "2024-12-22 13:00:00",
      PaymentType: "Credit",
    };

    const result = await parseResult(rawResult);

    expect(result.success).toBe(true);
    expect(result.status).toBe("SUCCESS");
    expect(result.tradeNo).toBe(rawResult.TradeNo);
    expect(result.orderId).toBe(rawResult.MerTradeNo);
    expect(result.amount).toBe(1000);
    expect(result.paymentType).toBe("Credit");
    expect(result.paidAt).toBeInstanceOf(Date);
  });

  it("parses failed payment results", async () => {
    const rawResult = {
      Status: "FAILED",
      Message: "交易失敗：卡號錯誤",
      MerTradeNo: "ORDER-001",
    };

    const result = await parseResult(rawResult);

    expect(result.success).toBe(false);
    expect(result.status).toBe("FAILED");
    expect(result.errorMessage).toBe("交易失敗：卡號錯誤");
  });

  it("handles missing fields", async () => {
    const result = await parseResult({
      Status: "SUCCESS",
      MerTradeNo: "ORDER-001",
    });

    expect(result.success).toBe(true);
    expect(result.amount).toBeUndefined();
    expect(result.paidAt).toBeUndefined();
  });

  it("handles invalid dates without throwing", async () => {
    const result = await parseResult({
      Status: "SUCCESS",
      MerTradeNo: "ORDER-001",
      PayTime: "invalid-date",
    });

    expect(result.paidAt).toBeUndefined();
  });

  it("parses card fields for credit card payment", async () => {
    const result = await parseResult({
      Status: "SUCCESS",
      MerTradeNo: "ORDER-001",
      PaymentType: "Credit",
      Card6No: "400022",
      Card4No: "1234",
    });

    expect(result.cardFingerprint).toBeTruthy();
    expect(result.cardFingerprint).toHaveLength(64);
    expect(result.cardFingerprint).toBe(NODE_CRYPTO_CARD_FINGERPRINT);
    expect(result.cardLast4).toBe("1234");
  });

  it("parses card fields using CardNo fallback", async () => {
    const result = await parseResult({
      Status: "SUCCESS",
      MerTradeNo: "ORDER-001",
      PaymentType: "Credit",
      CardNo: "400022******1234",
    });

    expect(result.cardFingerprint).toBe(NODE_CRYPTO_CARD_FINGERPRINT);
    expect(result.cardLast4).toBe("1234");
  });

  it("does not parse card fields for ATM/CVS payments", async () => {
    const result = await parseResult({
      Status: "SUCCESS",
      MerTradeNo: "ORDER-001",
      PaymentType: "ATM",
      Amt: "1000",
    });

    expect(result.cardFingerprint).toBeUndefined();
    expect(result.cardLast4).toBeUndefined();
  });

  it("generates consistent fingerprints across parseResult calls", async () => {
    const rawResult = {
      Status: "SUCCESS",
      MerTradeNo: "ORDER-001",
      Card6No: "400022",
      Card4No: "1234",
    };

    const result1 = await parseResult(rawResult);
    const result2 = await parseResult(rawResult);

    expect(result1.cardFingerprint).toBe(result2.cardFingerprint);
  });

  it("processResult verifies hash, decrypts, and parses the result", async () => {
    const encrypted = await encrypt(
      {
        Status: "SUCCESS",
        TradeNo: "20241222123456",
        MerTradeNo: "ORDER-001",
        Amt: "1000",
      },
      TEST_HASH_KEY,
      TEST_HASH_IV,
    );
    const hash = await generateHash(encrypted, TEST_HASH_KEY, TEST_HASH_IV);

    const result = await processResult(encrypted, hash, testConfig);

    expect(result.success).toBe(true);
    expect(result.tradeNo).toBe("20241222123456");
  });

  it("processResult rejects invalid signatures", async () => {
    const encrypted = await encrypt({ Status: "SUCCESS" }, TEST_HASH_KEY, TEST_HASH_IV);

    await expect(processResult(encrypted, "WRONG_HASH_VALUE", testConfig)).rejects.toThrow(
      PayuniError,
    );
  });

  it("createEncryptedRequest returns EncryptInfo and matching HashInfo", async () => {
    const request = await createEncryptedRequest(
      {
        orderId: "ORDER-001",
        amount: 1000,
        itemDesc: "測試商品",
        email: "test@example.com",
        returnUrl: "https://example.com/callback",
        notifyUrl: "https://example.com/webhook",
      },
      testConfig,
    );

    expect(request.EncryptInfo).toMatch(/^[0-9a-f]+$/i);
    await expect(
      verifyHash(request.EncryptInfo, request.HashInfo, TEST_HASH_KEY, TEST_HASH_IV),
    ).resolves.toBe(true);
  });
});

describe("PAYUNi card utils", () => {
  it("returns null when card fields are unavailable", async () => {
    await expect(generateCardFingerprint()).resolves.toBeNull();
    expect(extractCardLast4()).toBeNull();
  });

  it("extracts last 4 from Card4No or CardNo fallback", () => {
    expect(extractCardLast4(" 1234 ")).toBe("1234");
    expect(extractCardLast4(undefined, "400022******5678")).toBe("5678");
  });
});

describe("PayuniError", () => {
  it("sets error code and message", () => {
    const error = new PayuniError("DECRYPT_FAILED", "解密失敗");

    expect(error.code).toBe("DECRYPT_FAILED");
    expect(error.message).toBe("解密失敗");
    expect(error.name).toBe("PayuniError");
  });

  it("is an Error instance", () => {
    const error = new PayuniError("TEST_ERROR", "測試錯誤");

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(PayuniError);
  });
});
