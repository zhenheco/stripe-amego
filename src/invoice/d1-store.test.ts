// D1Store — invoice repo + state machine over D1 (miniflare).
//
// Behaviours under test (user-observable building blocks for the webhook/retry stages):
//   1. createPendingInvoice INSERTs a pending row + is idempotent on EACH of the Stripe
//      refs (session/invoice/charge/payment_intent) AND order_id.
//   2. markIssued: pending|failed -> issued, fills amego_* + mof_verify_url + issued_at, clears next_retry_at.
//   3. markFailed: retry_count+1, stores last_error/response; schedules exponential backoff
//      while retry_count<max_retries; DLQ (next_retry_at NULL) once retry_count>=max_retries.
//   4. markVoided: issued -> voided. markAllowance: issued -> allowance (+allowance_number).
//   5. listPendingForRetry: windows on status='failed' AND next_retry_at<=now AND retry_count<max.
//   6. findByStripeRef: resolves by session/invoice/charge/payment_intent id.
//
// Applies the package's own canonical INVOICES_MIGRATION_SQL via splitSqlStatements, matching
// the production migration runner's statement splitting exactly.

import { Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { D1Database } from "@cloudflare/workers-types";
import { D1Store } from "./d1-store";
import { INVOICES_MIGRATION_SQL, splitSqlStatements } from "./migration";
import type { PendingInvoiceInput } from "./store";

const baseInput = (over: Partial<PendingInvoiceInput> = {}): PendingInvoiceInput => ({
  source: "credits",
  orderId: `ord-${crypto.randomUUID()}`,
  amount: 1200,
  userId: "user-1",
  buyer: { invoice_type: "b2c" },
  ...over,
});

describe("D1Store invoices repo + state machine", () => {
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

  describe("createPendingInvoice", () => {
    it("inserts a pending row with snapshot + defaults", async () => {
      const input = baseInput({
        orderId: "ord-create-1",
        stripeSessionId: "cs_create_1",
        buyer: {
          invoice_type: "b2b",
          buyer_name: "真禾股份有限公司",
          buyer_tax_id: "12345678",
          buyer_email: "a@b.co",
          carrier_type: "3J0002",
          carrier_id: "/ABC123+",
          npoban: null,
        },
      });
      const { row, created } = await store.createPendingInvoice(input);
      expect(created).toBe(true);
      expect(row.id).toBeTruthy();
      expect(row.status).toBe("pending");
      expect(row.source).toBe("credits");
      expect(row.order_id).toBe("ord-create-1");
      expect(row.stripe_session_id).toBe("cs_create_1");
      expect(row.stripe_payment_intent_id).toBeNull();
      expect(row.amount).toBe(1200);
      expect(row.currency).toBe("TWD");
      expect(row.invoice_type).toBe("b2b");
      expect(row.buyer_name).toBe("真禾股份有限公司");
      expect(row.buyer_tax_id).toBe("12345678");
      expect(row.carrier_type).toBe("3J0002");
      expect(row.carrier_id).toBe("/ABC123+");
      expect(row.retry_count).toBe(0);
      expect(row.max_retries).toBe(3);
      expect(row.next_retry_at).toBeNull();
      expect(row.amego_invoice_number).toBeNull();
    });

    it("is idempotent on stripe_session_id (returns existing row, created=false)", async () => {
      const first = await store.createPendingInvoice(
        baseInput({ orderId: "ord-s-1", stripeSessionId: "cs_idem" }),
      );
      const second = await store.createPendingInvoice(
        baseInput({ orderId: "ord-s-2", stripeSessionId: "cs_idem" }),
      );
      expect(first.created).toBe(true);
      expect(second.created).toBe(false);
      expect(second.row.id).toBe(first.row.id);
      expect(second.row.order_id).toBe("ord-s-1");
      const count = await db.prepare("SELECT COUNT(*) AS n FROM invoices").first<{ n: number }>();
      expect(count?.n).toBe(1);
    });

    it("is idempotent on stripe_invoice_id", async () => {
      const first = await store.createPendingInvoice(
        baseInput({ source: "subscription", orderId: "ord-i-1", stripeInvoiceId: "in_idem" }),
      );
      const second = await store.createPendingInvoice(
        baseInput({ source: "subscription", orderId: "ord-i-2", stripeInvoiceId: "in_idem" }),
      );
      expect(second.created).toBe(false);
      expect(second.row.id).toBe(first.row.id);
    });

    it("is idempotent on stripe_charge_id", async () => {
      const first = await store.createPendingInvoice(
        baseInput({ orderId: "ord-c-1", stripeChargeId: "ch_idem" }),
      );
      const second = await store.createPendingInvoice(
        baseInput({ orderId: "ord-c-2", stripeChargeId: "ch_idem" }),
      );
      expect(second.created).toBe(false);
      expect(second.row.id).toBe(first.row.id);
    });

    it("persists stripe_payment_intent_id and is idempotent on it", async () => {
      const first = await store.createPendingInvoice(
        baseInput({ orderId: "ord-pi-1", stripePaymentIntentId: "pi_idem" }),
      );
      expect(first.created).toBe(true);
      expect(first.row.stripe_payment_intent_id).toBe("pi_idem");

      const second = await store.createPendingInvoice(
        baseInput({ orderId: "ord-pi-2", stripePaymentIntentId: "pi_idem" }),
      );
      expect(second.created).toBe(false);
      expect(second.row.id).toBe(first.row.id);
      const count = await db.prepare("SELECT COUNT(*) AS n FROM invoices").first<{ n: number }>();
      expect(count?.n).toBe(1);
    });

    it("is idempotent on order_id even when no stripe refs match", async () => {
      const first = await store.createPendingInvoice(baseInput({ orderId: "ord-shared" }));
      const second = await store.createPendingInvoice(baseInput({ orderId: "ord-shared" }));
      expect(second.created).toBe(false);
      expect(second.row.id).toBe(first.row.id);
      const count = await db.prepare("SELECT COUNT(*) AS n FROM invoices").first<{ n: number }>();
      expect(count?.n).toBe(1);
    });
  });

  describe("markIssued", () => {
    it("transitions pending -> issued and fills amego fields + mof url + issued_at", async () => {
      const { row } = await store.createPendingInvoice(baseInput({ orderId: "ord-issue-1" }));
      const issued = await store.markIssued(row.id, {
        invoiceNumber: "AB12345678",
        randomNumber: "4567",
        invoiceDate: "20260602",
        rawJson: '{"code":0}',
      });
      expect(issued.status).toBe("issued");
      expect(issued.amego_invoice_number).toBe("AB12345678");
      expect(issued.amego_random_code).toBe("4567");
      expect(issued.amego_invoice_date).toBe("20260602");
      expect(issued.amego_response_json).toBe('{"code":0}');
      expect(issued.mof_verify_url).toContain("AB12345678");
      expect(issued.mof_verify_url).toContain("4567");
      expect(issued.issued_at).toBeTruthy();
      expect(issued.next_retry_at).toBeNull();
    });

    it("can issue a previously failed row (failed -> issued, clears next_retry_at)", async () => {
      const { row } = await store.createPendingInvoice(baseInput({ orderId: "ord-issue-2" }));
      await store.markFailed(row.id, "transient", '{"code":10}');
      const issued = await store.markIssued(row.id, {
        invoiceNumber: "CD1",
        randomNumber: "0001",
        invoiceDate: "20260603",
        rawJson: "{}",
      });
      expect(issued.status).toBe("issued");
      expect(issued.next_retry_at).toBeNull();
    });
  });

  describe("markFailed (backoff + DLQ)", () => {
    it("schedules an exponential backoff while under max_retries", async () => {
      const now = new Date("2026-06-02T00:00:00Z");
      const { row } = await store.createPendingInvoice(baseInput({ orderId: "ord-fail-1" }), now);

      const f1 = await store.markFailed(row.id, "amego 10 維護中", '{"code":10}', now);
      expect(f1.status).toBe("failed");
      expect(f1.retry_count).toBe(1);
      expect(f1.last_error).toContain("維護中");
      expect(f1.amego_response_json).toBe('{"code":10}');
      // retry_count=1 -> 2^1 = 2 minutes after now
      expect(f1.next_retry_at).toBe("2026-06-02 00:02:00");

      const f2 = await store.markFailed(row.id, "again", null, now);
      expect(f2.retry_count).toBe(2);
      // 2^2 = 4 minutes
      expect(f2.next_retry_at).toBe("2026-06-02 00:04:00");
    });

    it("goes to DLQ (next_retry_at NULL) once retry_count reaches max_retries", async () => {
      const now = new Date("2026-06-02T00:00:00Z");
      const { row } = await store.createPendingInvoice(baseInput({ orderId: "ord-fail-2" }), now);
      await store.markFailed(row.id, "e1", null, now); // count 1
      await store.markFailed(row.id, "e2", null, now); // count 2
      const f3 = await store.markFailed(row.id, "e3", null, now); // count 3 == max
      expect(f3.retry_count).toBe(3);
      expect(f3.status).toBe("failed");
      expect(f3.next_retry_at).toBeNull(); // DLQ — no further scheduled retry
    });
  });

  describe("markVoided / markAllowance", () => {
    it("transitions issued -> voided", async () => {
      const { row } = await store.createPendingInvoice(baseInput({ orderId: "ord-void-1" }));
      await store.markIssued(row.id, {
        invoiceNumber: "AB1",
        randomNumber: "1111",
        invoiceDate: "20260602",
        rawJson: "{}",
      });
      const voided = await store.markVoided(row.id, '{"code":0,"void":true}');
      expect(voided.status).toBe("voided");
      expect(voided.amego_response_json).toBe('{"code":0,"void":true}');
    });

    it("transitions issued -> allowance and stores allowance_number", async () => {
      const { row } = await store.createPendingInvoice(baseInput({ orderId: "ord-allow-1" }));
      await store.markIssued(row.id, {
        invoiceNumber: "AB2",
        randomNumber: "2222",
        invoiceDate: "20260602",
        rawJson: "{}",
      });
      const allowed = await store.markAllowance(row.id, "ALW0001", '{"code":0}');
      expect(allowed.status).toBe("allowance");
      expect(allowed.allowance_number).toBe("ALW0001");
    });
  });

  describe("listPendingForRetry", () => {
    it("returns only failed rows whose next_retry_at is due and under max_retries", async () => {
      const now = new Date("2026-06-02T01:00:00Z");

      // Due: failed, next_retry_at in the past, retry_count < max.
      const due = await store.createPendingInvoice(baseInput({ orderId: "ord-due" }), now);
      await store.markFailed(due.row.id, "e", null, new Date("2026-06-02T00:00:00Z")); // schedules +2m -> 00:02, < now

      // Not yet due: scheduled in the future.
      const future = await store.createPendingInvoice(baseInput({ orderId: "ord-future" }), now);
      await store.markFailed(future.row.id, "e", null, new Date("2026-06-02T02:00:00Z")); // +2m -> 02:02 > now

      // DLQ: failed but next_retry_at NULL (exhausted).
      const dlq = await store.createPendingInvoice(baseInput({ orderId: "ord-dlq" }), now);
      const past = new Date("2026-06-02T00:00:00Z");
      await store.markFailed(dlq.row.id, "e", null, past);
      await store.markFailed(dlq.row.id, "e", null, past);
      await store.markFailed(dlq.row.id, "e", null, past); // -> DLQ

      // Issued: not a retry candidate.
      const issued = await store.createPendingInvoice(baseInput({ orderId: "ord-issued" }), now);
      await store.markIssued(issued.row.id, {
        invoiceNumber: "X",
        randomNumber: "0000",
        invoiceDate: "20260602",
        rawJson: "{}",
      });

      const batch = await store.listPendingForRetry(now);
      const ids = batch.map((r) => r.id);
      expect(ids).toContain(due.row.id);
      expect(ids).not.toContain(future.row.id);
      expect(ids).not.toContain(dlq.row.id);
      expect(ids).not.toContain(issued.row.id);
    });

    it("honours the limit", async () => {
      const now = new Date("2026-06-02T01:00:00Z");
      const scheduledAt = new Date("2026-06-02T00:00:00Z");
      for (let i = 0; i < 5; i++) {
        const { row } = await store.createPendingInvoice(baseInput({ orderId: `ord-lim-${i}` }), now);
        await store.markFailed(row.id, "e", null, scheduledAt);
      }
      const batch = await store.listPendingForRetry(now, 2);
      expect(batch.length).toBe(2);
    });
  });

  describe("findByStripeRef", () => {
    it("resolves by sessionId / invoiceId / chargeId / paymentIntentId", async () => {
      const a = await store.createPendingInvoice(
        baseInput({ orderId: "ord-ref-s", stripeSessionId: "cs_ref" }),
      );
      const b = await store.createPendingInvoice(
        baseInput({ source: "subscription", orderId: "ord-ref-i", stripeInvoiceId: "in_ref" }),
      );
      const c = await store.createPendingInvoice(
        baseInput({ orderId: "ord-ref-c", stripeChargeId: "ch_ref" }),
      );
      const d = await store.createPendingInvoice(
        baseInput({ orderId: "ord-ref-pi", stripePaymentIntentId: "pi_ref" }),
      );

      expect((await store.findByStripeRef({ sessionId: "cs_ref" }))?.id).toBe(a.row.id);
      expect((await store.findByStripeRef({ invoiceId: "in_ref" }))?.id).toBe(b.row.id);
      expect((await store.findByStripeRef({ chargeId: "ch_ref" }))?.id).toBe(c.row.id);
      expect((await store.findByStripeRef({ paymentIntentId: "pi_ref" }))?.id).toBe(d.row.id);
    });

    it("returns null when nothing matches", async () => {
      expect(await store.findByStripeRef({ sessionId: "cs_missing" })).toBeNull();
      expect(await store.findByStripeRef({ paymentIntentId: "pi_missing" })).toBeNull();
      expect(await store.findByStripeRef({})).toBeNull();
    });
  });
});
