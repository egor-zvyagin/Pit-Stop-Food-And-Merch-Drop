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
 * A collection PIN has only 9,000 values, so guesses are counted per order:
 * after this many wrong PINs the order accepts no PIN at all until the
 * window ends. Staff are not affected; they use the staff PIN.
 */
export const ORDER_PIN_MAX_FAILURES = 5;
export const ORDER_PIN_WINDOW_SECS = 15 * 60;
const ORDER_PIN_SCOPE = 'ORDERPIN';

export function isVendorRequest(request: Request): boolean {
  return validateVendorAuth(request).authenticated;
}

export function orderPinFromRequest(request: Request, bodyPin?: string | null): string {
  return (request.headers.get('x-order-pin') || bodyPin || '').trim();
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
 * A supplied collection PIN is only compared while the order is under its
 * limit of wrong guesses. Each comparison is counted first and handed back
 * when the PIN was right, so parallel guesses cannot outrun the limit.
 *
 * Pass `isVendor` when the route has already checked the staff PIN.
 */
export async function resolveOrderAccess(
  request: Request,
  order: { orderId: string; pinCode?: string },
  bodyPin?: string | null,
  isVendor: boolean = isVendorRequest(request)
): Promise<OrderAccessResult> {
  if (isVendor) {
    return { access: 'vendor', pinLocked: false };
  }

  const suppliedPin = orderPinFromRequest(request, bodyPin);
  if (!suppliedPin || !order.pinCode) {
    return { access: 'public', pinLocked: false };
  }

  const before = await db.peekAttempts(ORDER_PIN_SCOPE, order.orderId, ORDER_PIN_WINDOW_SECS);
  if (before.count >= ORDER_PIN_MAX_FAILURES) {
    return { access: 'public', pinLocked: true, retryAfterSecs: before.retryAfterSecs };
  }

  const counted = await db.countAttempt(ORDER_PIN_SCOPE, order.orderId, ORDER_PIN_WINDOW_SECS);
  if (counted.count > ORDER_PIN_MAX_FAILURES) {
    return { access: 'public', pinLocked: true, retryAfterSecs: counted.retryAfterSecs };
  }

  if (safeEqual(suppliedPin, String(order.pinCode))) {
    await db.forgiveAttempt(counted.windowKey);
    return { access: 'owner', pinLocked: false };
  }

  const pinLocked = counted.count >= ORDER_PIN_MAX_FAILURES;
  return {
    access: 'public',
    pinLocked,
    ...(pinLocked ? { retryAfterSecs: counted.retryAfterSecs } : {}),
  };
}

/**
 * What a ticket code alone may see of an order: enough for the "past orders"
 * list and "Order again".
 *
 * Built field by field on purpose. A ticket code is printed on the ticket and
 * easy to guess, so nothing reaches this view unless it is named here: no
 * collection PIN, no signed pass, no seat note, and nothing a stored record
 * may gain later.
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
