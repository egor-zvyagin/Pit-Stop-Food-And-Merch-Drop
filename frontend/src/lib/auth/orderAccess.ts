import { db } from '@/lib/db/client';
import type { HistoryOrder, OrderRecord } from '@/lib/types';
import { safeEqual, validateVendorAuth } from './vendorAuth';

/**
 * Who is asking about an order.
 * - vendor: sent the staff PIN (X-Vendor-Pin)
 * - owner:  sent this order's own collection PIN (X-Order-Pin)
 * - public: anyone else, for example someone holding a shared tracker link
 *
 * An order ID is not a secret (it is in every shared tracker link), so the ID
 * alone must never unlock the collection PIN or the signed QR pass.
 */
export type OrderAccess = 'vendor' | 'owner' | 'public';

/** Fields of an order record that prove ownership and so must stay private. */
export const ORDER_SECRET_FIELDS = ['pinCode', 'qrPayload', 'signatureBase64'] as const;

/**
 * A collection PIN has only 9,000 values, so guesses are counted per order
 * in fixed 15-minute windows: once five wrong PINs are counted, the order
 * accepts no PIN until the window ends. Staff are not affected (they use the
 * staff PIN), and neither is an owner who proves ownership with the order's
 * signed pass, which cannot be guessed.
 */
export const ORDER_PIN_MAX_FAILURES = 5;
export const ORDER_PIN_WINDOW_SECS = 15 * 60;
export const ORDER_PIN_SCOPE = 'ORDERPIN';

export function isVendorRequest(request: Request): boolean {
  return validateVendorAuth(request).authenticated;
}

export function orderPinFromRequest(request: Request, bodyPin?: string | null): string {
  return (request.headers.get('x-order-pin') || bodyPin || '').trim();
}

/** The signed pass, from the X-Order-Pass header or the request body. */
export function orderPassFromRequest(request: Request, bodyPass?: string | null): string {
  return (request.headers.get('x-order-pass') || bodyPass || '').trim();
}

export interface OrderProof {
  /** Collection PIN sent in the request body, if any. */
  pin?: string | null;
  /** Signed pass sent in the request body, if any. */
  pass?: string | null;
}

export interface OrderAccessResult {
  access: OrderAccess;
  /** True when too many wrong PINs were sent and none is accepted for now. */
  pinLocked: boolean;
  /** Seconds until PINs are accepted again. Set only when pinLocked. */
  retryAfterSecs?: number;
}

/**
 * Decides what the caller may see or do with this order.
 *
 * An owner proves ownership with either of the two things returned when the
 * order was placed:
 * - the signed pass. It is long and random, so it is simply compared.
 * - the 4-digit collection PIN. Guessable, so each comparison is counted
 *   first, in one conditional write that refuses once the order is at its
 *   limit, and handed back when the PIN was right. Parallel guesses cannot
 *   outrun the limit, and a locked order is neither compared nor counted.
 *
 * Pass `isVendor` when the route has already checked the staff PIN.
 */
export async function resolveOrderAccess(
  request: Request,
  order: { orderId: string; pinCode?: string; qrPayload?: string },
  proof: OrderProof = {},
  isVendor: boolean = isVendorRequest(request)
): Promise<OrderAccessResult> {
  if (isVendor) {
    return { access: 'vendor', pinLocked: false };
  }

  const suppliedPass = orderPassFromRequest(request, proof.pass);
  if (suppliedPass && order.qrPayload && safeEqual(suppliedPass, String(order.qrPayload))) {
    return { access: 'owner', pinLocked: false };
  }

  const suppliedPin = orderPinFromRequest(request, proof.pin);
  if (!suppliedPin || !order.pinCode) {
    return { access: 'public', pinLocked: false };
  }

  const attempt = await db.countAttempt(
    ORDER_PIN_SCOPE,
    order.orderId,
    ORDER_PIN_WINDOW_SECS,
    ORDER_PIN_MAX_FAILURES
  );
  if (!attempt.counted) {
    return { access: 'public', pinLocked: true, retryAfterSecs: attempt.retryAfterSecs };
  }

  if (safeEqual(suppliedPin, String(order.pinCode))) {
    try {
      await db.forgiveAttempt(attempt.windowKey);
    } catch (err) {
      // The PIN was right. Failing to hand the attempt back leaves one count
      // too many for this window; that is no reason to refuse the owner.
      console.error('[order-access] could not hand back a correct PIN attempt:', err);
    }
    return { access: 'owner', pinLocked: false };
  }

  const pinLocked = attempt.count >= ORDER_PIN_MAX_FAILURES;
  return {
    access: 'public',
    pinLocked,
    ...(pinLocked ? { retryAfterSecs: attempt.retryAfterSecs } : {}),
  };
}

/**
 * What a ticket code alone may see of an order: enough for the "past orders"
 * list and "Order again".
 *
 * Built field by field on purpose. A ticket code is printed on the ticket and
 * easy to guess, so nothing reaches this view unless it is named here: no
 * collection PIN, no signed pass, and nothing a stored record may gain later.
 */
export function toHistoryOrder(order: OrderRecord): HistoryOrder {
  return {
    orderId: order.orderId,
    status: order.status,
    paymentStatus: order.paymentStatus,
    isGroupOrder: Boolean(order.isGroupOrder),
    items: order.items.map((item) => ({
      itemId: item.itemId,
      name: item.name,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      ...(item.options && item.options.length > 0 ? { options: [...item.options] } : {}),
    })),
    subtotal: order.subtotal,
    discountAmount: order.discountAmount,
    serviceFee: order.serviceFee,
    total: order.total,
    loyaltyPointsEarned: order.loyaltyPointsEarned,
    pickupStationId: order.pickupStationId,
    pickupStationName: order.pickupStationName,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}
