// @zhenheco/stripe-amego/migration — canonical `invoices` SSOT schema as a string.
//
// The SQL is inlined here (mirror of ./migration.sql) so Workers consumers can apply it
// without a bundler asset import. Keep this in sync with ./migration.sql.

/** Canonical `invoices` table + indexes (generic, host-agnostic). */
export const INVOICES_MIGRATION_SQL = `CREATE TABLE invoices (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL CHECK(source IN ('credits','subscription')),
  user_id TEXT,
  chapter_id TEXT,
  subscription_id TEXT,
  order_id TEXT NOT NULL,
  stripe_session_id TEXT,
  stripe_invoice_id TEXT,
  stripe_charge_id TEXT,
  stripe_payment_intent_id TEXT,
  amount INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'TWD',
  invoice_type TEXT NOT NULL DEFAULT 'b2c' CHECK(invoice_type IN ('b2c','b2b')),
  buyer_name TEXT, buyer_tax_id TEXT, buyer_email TEXT,
  carrier_type TEXT CHECK(carrier_type IS NULL OR carrier_type IN ('3J0002','CQ0001')), carrier_id TEXT, npoban TEXT,
  amego_invoice_number TEXT, amego_random_code TEXT, amego_invoice_date TEXT, amego_response_json TEXT, mof_verify_url TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','issued','voided','allowance','failed')),
  allowance_number TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0, max_retries INTEGER NOT NULL DEFAULT 3,
  last_error TEXT, next_retry_at TEXT, issued_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX idx_invoices_stripe_session ON invoices(stripe_session_id) WHERE stripe_session_id IS NOT NULL;
CREATE UNIQUE INDEX idx_invoices_stripe_invoice ON invoices(stripe_invoice_id) WHERE stripe_invoice_id IS NOT NULL;
CREATE UNIQUE INDEX idx_invoices_stripe_pi ON invoices(stripe_payment_intent_id) WHERE stripe_payment_intent_id IS NOT NULL;
CREATE UNIQUE INDEX idx_invoices_order_id ON invoices(order_id);
CREATE INDEX idx_invoices_chapter ON invoices(chapter_id, created_at DESC);
CREATE INDEX idx_invoices_user ON invoices(user_id, created_at DESC);
CREATE INDEX idx_invoices_retry ON invoices(status, next_retry_at) WHERE status='failed';`;

/**
 * Split a SQL migration string into individual statements, matching the production
 * migration runner's behavior (split on ';\n', strip comment lines).
 */
export function splitSqlStatements(sql: string): string[] {
  return sql
    .split(/;\s*\n/g)
    .map((s) =>
      s
        .split("\n")
        .filter((l) => !l.trim().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter(Boolean);
}
