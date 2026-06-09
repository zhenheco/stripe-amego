// fulfillInvoice orchestration over D1Store (miniflare) + mocked Amego fetch.
//
// Behaviours under test (shared by webhook ack path + retry cron):
//   1. issued path: Amego code:0 -> createPendingInvoice -> issueInvoice -> markIssued;
//      returns {action:'issued'}, row.status==='issued', amego fields filled, fetch hit ONCE.
//   2. failed path: Amego code:16 (sign error) -> markFailed -> action:'failed', status:'failed',
//      retry scheduled (next_retry_at set, retry_count 1), and fulfillInvoice DOES NOT throw
//      (the webhook MUST still ack Stripe with 200).
//   3. placeholder path: amegoConfig=null -> leave status='pending',
//      action:'placeholder', NO fetch attempted, NO throw.
//   4. duplicate path: replay the same stripe_session_id after it was already issued ->
//      action:'duplicate', no 2nd row inserted, no 2nd Amego call.
//
// Applies the package's own INVOICES_MIGRATION_SQL. Amego HTTP is mocked via fetch.

import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { D1Database } from "@cloudflare/workers-types";
import { D1Store } from "./d1-store";
import { INVOICES_MIGRATION_SQL, splitSqlStatements } from "./migration";
import { fulfillInvoice, retryInvoice, type FulfillInvoiceInput } from "./fulfillment";
import type { AmegoConfig } from "../amego/types";

const configuredConfig: AmegoConfig = {
  appKey: "test-app-key-xyz",
  merchantId: "12345678",
  endpoint: "https://invoice-api.amego.tw",
};

const baseInput = (over: Partial<FulfillInvoiceInput> = {}): FulfillInvoiceInput => ({
  source: "credits",
  orderId: `ord-${crypto.randomUUID()}`,
  amount: 1200,
  userId: "user-1",
  creditPoints: 100,
  buyer: { invoice_type: "b2c" },
  ...over,
});

const amegoOk = () =>
  vi.fn(async () =>
    new Response(
      JSON.stringify({
        code: 0,
        invoice_number: "AB12345678",
        random_number: "4567",
        invoice_date: "20260602",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ),
  );

const amegoSignError = () =>
  vi.fn(async () =>
    new Response(JSON.stringify({ code: 16, msg: "簽名驗證錯誤" }), { status: 200 }),
  );

describe("fulfillInvoice orchestration", () => {
  let mf: Miniflare;
  let db: D1Database;
  let store: D1Store;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: `export default { async fetch() { return new Response("ok"); } }`,
      d1Databases: ["DB"],
      unstable_splitSqlQuery: false,
    } as ConstructorParameters<typeof Miniflare>[0]);
    await mf.ready;
    db = (await mf.getD1Database("DB")) as unknown as D1Database;
    for (const stmt of splitSqlStatements(INVOICES_MIGRATION_SQL)) {
      await db.prepare(stmt).run();
    }
    store = new D1Store(db);
  });

  afterAll(async () => {
    await mf?.dispose();
  });

  beforeEach(async () => {
    await db.prepare("DELETE FROM invoices").run();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("issued path: code:0 -> status issued, fetch hit once", async () => {
    const fetchMock = amegoOk();
    vi.stubGlobal("fetch", fetchMock);

    const result = await fulfillInvoice(
      store,
      configuredConfig,
      baseInput({ orderId: "ord-issued-1", stripeSessionId: "cs_issued_1" }),
    );

    expect(result.action).toBe("issued");
    expect(result.row.status).toBe("issued");
    expect(result.row.amego_invoice_number).toBe("AB12345678");
    expect(result.row.amego_random_code).toBe("4567");
    expect(result.row.amego_invoice_date).toBe("20260602");
    expect(result.row.mof_verify_url).toContain("AB12345678");
    expect(result.row.issued_at).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const count = await db.prepare("SELECT COUNT(*) AS n FROM invoices").first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("failed path: code:16 -> status failed, retry scheduled, NO throw", async () => {
    vi.stubGlobal("fetch", amegoSignError());
    const now = new Date("2026-06-02T00:00:00Z");

    const result = await fulfillInvoice(
      store,
      configuredConfig,
      baseInput({ orderId: "ord-failed-1", stripeSessionId: "cs_failed_1" }),
      now,
    );

    expect(result.action).toBe("failed");
    expect(result.row.status).toBe("failed");
    expect(result.row.retry_count).toBe(1);
    // retry_count=1 -> 2^1 = 2 minutes after now
    expect(result.row.next_retry_at).toBe("2026-06-02 00:02:00");
    expect(result.row.last_error).toContain("16");
    expect(result.error).toBeTruthy();
    // The row exists and is recoverable by the retry cron.
    const stored = await db
      .prepare("SELECT status FROM invoices WHERE order_id = ?1")
      .bind("ord-failed-1")
      .first<{ status: string }>();
    expect(stored?.status).toBe("failed");
  });

  it("placeholder path: amegoConfig null -> status pending, no fetch, no throw", async () => {
    const fetchMock = amegoOk();
    vi.stubGlobal("fetch", fetchMock);

    const result = await fulfillInvoice(
      store,
      null,
      baseInput({ orderId: "ord-placeholder-1", stripeSessionId: "cs_placeholder_1" }),
    );

    expect(result.action).toBe("placeholder");
    expect(result.row.status).toBe("pending");
    expect(result.row.amego_invoice_number).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("placeholder path: amegoConfig present but missing keys -> placeholder", async () => {
    const fetchMock = amegoOk();
    vi.stubGlobal("fetch", fetchMock);

    const result = await fulfillInvoice(
      store,
      { appKey: "", merchantId: "", endpoint: "https://invoice-api.amego.tw" },
      baseInput({ orderId: "ord-placeholder-2", stripeSessionId: "cs_placeholder_2" }),
    );

    expect(result.action).toBe("placeholder");
    expect(result.row.status).toBe("pending");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("duplicate path: replay same stripe_session_id after issue -> action duplicate, no 2nd row/call", async () => {
    const fetchMock = amegoOk();
    vi.stubGlobal("fetch", fetchMock);
    const input = baseInput({ orderId: "ord-dup-1", stripeSessionId: "cs_dup_1" });

    const first = await fulfillInvoice(store, configuredConfig, input);
    expect(first.action).toBe("issued");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Replay with the same session id but a different order id (Stripe redelivery).
    const replay = await fulfillInvoice(
      store,
      configuredConfig,
      baseInput({ orderId: "ord-dup-2", stripeSessionId: "cs_dup_1" }),
    );
    expect(replay.action).toBe("duplicate");
    expect(replay.row.id).toBe(first.row.id);
    expect(fetchMock).toHaveBeenCalledTimes(1); // NOT called a second time

    const count = await db.prepare("SELECT COUNT(*) AS n FROM invoices").first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("derives a credits description (體驗點數 N 點)", async () => {
    let capturedBody = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        capturedBody = String(init.body);
        return new Response(
          JSON.stringify({ code: 0, invoice_number: "AB1", random_number: "0001", invoice_date: "20260602" }),
          { status: 200 },
        );
      }),
    );
    await fulfillInvoice(
      store,
      configuredConfig,
      baseInput({ source: "credits", orderId: "ord-desc-credits", creditPoints: 100 }),
    );
    const data = new URLSearchParams(capturedBody).get("data")!;
    expect(data).toContain("體驗點數 100 點");
  });

  it("derives a subscription description (分會訂閱 <plan>)", async () => {
    let capturedBody = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        capturedBody = String(init.body);
        return new Response(
          JSON.stringify({ code: 0, invoice_number: "AB2", random_number: "0002", invoice_date: "20260602" }),
          { status: 200 },
        );
      }),
    );
    await fulfillInvoice(
      store,
      configuredConfig,
      baseInput({
        source: "subscription",
        orderId: "ord-desc-sub",
        chapterId: "chap-1",
        subscriptionId: "sub_1",
        planLabel: "月訂閱",
      }),
    );
    const data = new URLSearchParams(capturedBody).get("data")!;
    expect(data).toContain("分會訂閱 月訂閱");
  });

  describe("retryInvoice", () => {
    it("re-issues a previously failed row (failed -> issued)", async () => {
      vi.stubGlobal("fetch", amegoSignError());
      const now = new Date("2026-06-02T00:00:00Z");
      const failed = await fulfillInvoice(
        store,
        configuredConfig,
        baseInput({ orderId: "ord-retry-1", stripeSessionId: "cs_retry_1" }),
        now,
      );
      expect(failed.row.status).toBe("failed");

      // Amego recovers on retry.
      vi.unstubAllGlobals();
      vi.stubGlobal("fetch", amegoOk());
      const retried = await retryInvoice(store, configuredConfig, failed.row);
      expect(retried.action).toBe("issued");
      expect(retried.row.status).toBe("issued");
      expect(retried.row.amego_invoice_number).toBe("AB12345678");
    });

    it("marks failed again (and does not throw) when Amego still errors", async () => {
      vi.stubGlobal("fetch", amegoSignError());
      const now = new Date("2026-06-02T00:00:00Z");
      const failed = await fulfillInvoice(
        store,
        configuredConfig,
        baseInput({ orderId: "ord-retry-2", stripeSessionId: "cs_retry_2" }),
        now,
      );
      const later = new Date("2026-06-02T00:10:00Z");
      const retried = await retryInvoice(store, configuredConfig, failed.row, later);
      expect(retried.action).toBe("failed");
      expect(retried.row.status).toBe("failed");
      expect(retried.row.retry_count).toBe(2);
    });
  });
});
