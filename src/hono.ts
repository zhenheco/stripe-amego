// @zhenheco/stripe-amego/hono — thin Hono adapter.
//
// Most hosts compose the package primitives inside their own webhook handler (they own the
// business side effects: granting credits, activating subscriptions). This adapter is an
// optional convenience: it mounts a Stripe webhook route that verifies the signature and
// delegates the invoice part to the package, while letting the host plug in its side effects.
//
// Kept intentionally minimal: it depends only on a structural `HonoLike` so the package does
// not need a hard `hono` dependency. Hosts that want full control should skip this and call
// verifyStripeSignature + fulfillInvoice directly.

import type { AmegoConfig } from "./amego/types";
import type { InvoiceStore } from "./invoice/store";
import { fulfillInvoice, type FulfillInvoiceInput, type FulfillResult } from "./invoice/fulfillment";
import { verifyStripeSignature, type StripeConfig } from "./stripe/client";

/** Minimal structural shape of a Hono app's `.post(path, handler)` we rely on. */
export interface HonoLike {
  post(
    path: string,
    handler: (c: HonoContextLike) => Promise<Response> | Response,
  ): unknown;
}

/** Minimal structural shape of the Hono context bits the webhook handler uses. */
export interface HonoContextLike {
  req: {
    text(): Promise<string>;
    header(name: string): string | undefined;
  };
  json(data: unknown, status?: number): Response;
}

export interface StripeAmegoRouteOptions {
  store: InvoiceStore;
  stripeConfig: StripeConfig;
  amegoConfig: AmegoConfig | null;
  /** Webhook mount path (default: /webhooks/stripe). */
  path?: string;
  /**
   * Host-provided mapper from a verified Stripe event to a FulfillInvoiceInput.
   * Return null for events that should not produce an invoice.
   * The host should run its OWN business side effects before/around this.
   */
  mapEvent: (event: Record<string, unknown>) => FulfillInvoiceInput | null;
  /** Optional hook fired after the invoice is fulfilled (host side effects/logging). */
  onFulfilled?: (result: FulfillResult, event: Record<string, unknown>) => void | Promise<void>;
}

/**
 * Mount a Stripe webhook route that verifies the signature then fulfills the invoice.
 * Always acks with 200 on a verified event (so Stripe does not retry indefinitely);
 * a bad signature returns 400.
 */
export function registerStripeAmegoRoutes(app: HonoLike, opts: StripeAmegoRouteOptions): void {
  const path = opts.path ?? "/webhooks/stripe";
  app.post(path, async (c: HonoContextLike) => {
    const payload = await c.req.text();
    const sig = c.req.header("stripe-signature") ?? null;
    const valid = await verifyStripeSignature(payload, sig, opts.stripeConfig.webhookSecret);
    if (!valid) return c.json({ error: "invalid signature" }, 400);

    const event = JSON.parse(payload) as Record<string, unknown>;
    const input = opts.mapEvent(event);
    if (!input) return c.json({ received: true }, 200);

    const result = await fulfillInvoice(opts.store, opts.amegoConfig, input);
    if (opts.onFulfilled) await opts.onFulfilled(result, event);
    return c.json({ received: true, action: result.action }, 200);
  });
}
