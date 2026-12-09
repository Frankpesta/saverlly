import { getDeviceToken } from "./storage";

// Applying a code is not saving money: the shopper can still leave the cart. A final applied
// code's savings wait here, one per store, until the shopper reaches that store's
// order-confirmation page. Only then are they reported as a "purchased" event, the only kind
// lifetime savings count.

const PREFIX = "pendingSavings:";
/** How long after the code was applied the order can still be placed. */
export const PENDING_SAVINGS_TTL_MS = 24 * 60 * 60 * 1000;

export interface PendingSavings {
  /** Reused as the purchased event's ID, so one order can never be counted twice. */
  eventId: string;
  merchantId: string;
  couponId?: string;
  /** The code left applied, to recognise it when a later run finds it already in the cart. */
  code: string;
  amount: number;
  expiresAt: number;
  /** The identity it was saved under. A reviewer's savings never land on a device, or back. */
  token: string | null;
}

// Pages a store shows once the order has gone through: Shopify's thank-you page, WooCommerce's
// order-received, Magento's onepage/success, BigCommerce's and others' order-confirmation, Wix's
// thank-you-page, Squarespace's order-confirmed. Checkout steps that come before placing the
// order ("review", "confirm", "summary", "payment") are deliberately not matched: on many stores
// "confirm" is the last step before the order is placed. Each must be a whole path segment (or
// a query value), so a product page like /products/thank-you-card never counts as an order.
const ORDER_CONFIRMATION =
  /(?:^|[/?#&=])(?:thank[-_]?you(?:[-_]page)?|order[-_]?(?:received|confirmation|confirmed|complete|completed|success|placed)|orderconfirmation|ordercomplete|purchase[-_]?(?:complete|completed|confirmation)|checkout\/(?:onepage\/)?success|checkout\/(?:complete|completed|confirmation))(?:$|[/?#&=.])/;

/** Whether this address is a store's "your order has been placed" page. */
export function isOrderConfirmationUrl(href: string): boolean {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return false;
  }
  if (!url.protocol.startsWith("http")) return false;
  return ORDER_CONFIRMATION.test(
    (url.pathname + url.search + url.hash).toLowerCase(),
  );
}

/** Holds a final applied code's savings until the order is placed. Replaces any earlier one. */
export async function setPendingSavings(
  merchantId: string,
  code: string,
  amount: number,
  couponId?: string,
): Promise<void> {
  const record: PendingSavings = {
    eventId: crypto.randomUUID(),
    merchantId,
    ...(couponId ? { couponId } : {}),
    code,
    amount,
    expiresAt: Date.now() + PENDING_SAVINGS_TTL_MS,
    token: await getDeviceToken(),
  };
  await chrome.storage.local.set({ [PREFIX + merchantId]: record });
}

/** This store's pending savings, if any are still due, without removing them. */
export async function peekPendingSavings(
  merchantId: string,
): Promise<PendingSavings | null> {
  const key = PREFIX + merchantId;
  const record = (await chrome.storage.local.get(key))[key] as
    | PendingSavings
    | undefined;
  if (!record || record.expiresAt <= Date.now()) return null;
  return record.token === (await getDeviceToken()) ? record : null;
}

export function sameCode(a: string | null | undefined, b: string): boolean {
  return !!a && a.trim().toLowerCase() === b.trim().toLowerCase();
}

export async function clearPendingSavings(merchantId: string): Promise<void> {
  await chrome.storage.local.remove(PREFIX + merchantId);
}

export async function clearAllPendingSavings(): Promise<void> {
  const stored = await chrome.storage.local.get(null);
  const keys = Object.keys(stored).filter((key) => key.startsWith(PREFIX));
  if (keys.length) await chrome.storage.local.remove(keys);
}

/** Whether any store has savings waiting, so ordinary browsing never costs a merchant lookup. */
export async function hasPendingSavings(): Promise<boolean> {
  const stored = await chrome.storage.local.get(null);
  return Object.keys(stored).some((key) => key.startsWith(PREFIX));
}

/**
 * Removes and returns this store's pending savings if they are still due: not expired and saved
 * under the identity now in use. Anything else is discarded.
 */
export async function takePendingSavings(
  merchantId: string,
): Promise<PendingSavings | null> {
  const key = PREFIX + merchantId;
  const record = (await chrome.storage.local.get(key))[key] as
    | PendingSavings
    | undefined;
  if (!record) return null;
  await chrome.storage.local.remove(key);
  if (record.expiresAt <= Date.now()) return null;
  if (record.token !== (await getDeviceToken())) return null;
  return record;
}
