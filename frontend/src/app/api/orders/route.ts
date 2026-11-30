import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { db, OrderItemRecord, OrderRecord, InsufficientStockError, LockerTakenError } from '@/lib/db/client';
import { Ed25519PassEngine, OrderPassPayload } from '@/lib/crypto/passEngine';
import { PIT_STOPS } from '@/data/pitStopConstantData';
import { CATALOG_BY_ID, resolveOptionLabels } from '@/data/catalog';
import { calculateOrderPricing } from '@/lib/pricing';
import { CreateOrderSchema, MAX_QUANTITY_PER_LINE } from '@/lib/validation/schemas';
import { createRateLimiter } from '@/lib/validation/rateLimit';
import { createRequestLogger, generateRequestId } from '@/lib/logger';
import { validateVendorAuth } from '@/lib/auth/vendorAuth';

// Always run on request: these responses are live data and must never be
// frozen into the build.
export const dynamic = 'force-dynamic';

const rateLimiter = createRateLimiter('orders');
const staffRateLimiter = createRateLimiter('vendor');

/**
 * Generates an order ID adhering to canonical GP-2026-<6-character alphanumeric> format
 * Example: GP-2026-X9K2P4
 */
function generateOrderId(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let randomPart = '';
  for (let i = 0; i < 6; i++) {
    randomPart += chars.charAt(crypto.randomInt(chars.length));
  }
  return `GP-2026-${randomPart}`;
}

/** A 4-digit pickup PIN from the operating system's random source. */
function randomPin(): string {
  return String(crypto.randomInt(1000, 10000));
}

/**
 * Generates a collision-checked 4-digit pickup PIN
 */
async function generateUniquePin(): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const pin = randomPin();
    const existing = await db.getOrderByPin(pin);
    if (!existing) {
      return pin;
    }
  }
  return randomPin();
}

export async function POST(request: Request) {
  const requestId = generateRequestId();
  const logger = createRequestLogger({ requestId, route: '/api/orders', method: 'POST' });

  // Rate Limiting
  const limit = rateLimiter.consume(request);
  if (!limit.allowed && limit.response) {
    logger.log({ status: 429, error: 'Rate limit exceeded' });
    return limit.response;
  }

  try {
    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      logger.log({ status: 400, error: 'Malformed JSON payload' });
      return NextResponse.json(
        { success: false, error: 'Invalid JSON request body' },
        { status: 400 }
      );
    }

    // Zod validation
    const parsed = CreateOrderSchema.safeParse(rawBody);
    if (!parsed.success) {
      const errorMsg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', ');
      logger.log({ status: 400, error: errorMsg });
      return NextResponse.json(
        { success: false, error: errorMsg, details: parsed.error.issues },
        { status: 400 }
      );
    }

    const {
      items,
      pickupStationId,
      stationId,
      isGroupOrder = false,
      seatNote,
      ticketCode,
      promoCode,
    } = parsed.data;

    // Every line must name an item on the menu. Nothing about an item is
    // taken from the request: an unknown ID used to be named and priced by
    // the caller and skipped the stock check.
    const lines = items.map((i) => ({ ...i, catalogId: i.itemId || i.id || i.sku || '' }));
    const unknownItems = lines.map((l) => l.catalogId).filter((id) => !CATALOG_BY_ID.has(id));
    if (unknownItems.length > 0) {
      logger.log({ status: 400, error: 'Unknown item ID' });
      return NextResponse.json(
        {
          success: false,
          code: 'UNKNOWN_ITEM',
          error: 'One or more items are not on the menu',
          unknownItems: Array.from(new Set(unknownItems)).map((id) => id.slice(0, 64)),
        },
        { status: 400 }
      );
    }

    // The pickup pod must be one that exists; there is no default pod.
    const chosenStationId = (pickupStationId || stationId || '').toUpperCase();
    const targetPod = PIT_STOPS.find((p) => p.id === chosenStationId);
    if (!targetPod) {
      logger.log({ status: 400, error: 'Unknown pickup pod' });
      return NextResponse.json(
        { success: false, code: 'UNKNOWN_STATION', error: 'Choose a pickup pod for this order' },
        { status: 400 }
      );
    }

    // The app sends one line per item and set of options. Lines that repeat
    // the same item and options count as one line for the quantity limit, so
    // twenty copies of a line cannot carry twenty times the limit.
    const unitsPerLine = new Map<string, number>();
    for (const l of lines) {
      const key = `${l.catalogId}~${resolveOptionLabels(l.catalogId, l.options).join('+')}`;
      unitsPerLine.set(key, (unitsPerLine.get(key) ?? 0) + l.quantity);
    }
    if (Array.from(unitsPerLine.values()).some((units) => units > MAX_QUANTITY_PER_LINE)) {
      logger.log({ status: 400, error: 'Too many units of one item' });
      return NextResponse.json(
        {
          success: false,
          code: 'TOO_MANY_UNITS',
          error: `No more than ${MAX_QUANTITY_PER_LINE} of one item per order`,
        },
        { status: 400 }
      );
    }

    // 1. Authoritative pricing at the race flag the server holds. A flag sent
    // by the client is ignored, so nobody can claim a post-race discount
    // during a red flag.
    const activeCircuit = await db.getCircuitState();
    const pricing = calculateOrderPricing(
      lines.map((l) => ({ itemId: l.catalogId, quantity: l.quantity })),
      promoCode,
      activeCircuit
    );
    const voucherApplied = pricing.voucherDiscount > 0 || Boolean(pricing.freeItemApplied);

    // Standardize items with canonical catalog data
    const canonicalItems: OrderItemRecord[] = lines.map((l) => {
      const catItem = CATALOG_BY_ID.get(l.catalogId)!;
      // Only options the catalogue defines for this item reach the kitchen.
      const optionLabels = resolveOptionLabels(catItem.id, l.options);
      return {
        itemId: catItem.id,
        name: catItem.name,
        quantity: l.quantity,
        unitPrice: catItem.price,
        sku: catItem.id,
        image: catItem.image,
        ...(optionLabels.length > 0 ? { options: optionLabels } : {}),
      };
    });

    // 2. Concession Pod lookup & Smart Locker Bay allocation (#01..#08)
    const pinCode = await generateUniquePin();
    const orderId = generateOrderId();

    // 3. Issue Asymmetric Cryptographic Ed25519 Pass
    const currentEpoch = Math.floor(Date.now() / 1000);
    const passPayload: OrderPassPayload = {
      orderId,
      customerId: `TICKET-${ticketCode}`,
      targetStationId: targetPod.id,
      issuedAt: currentEpoch,
      expiresAt: currentEpoch + 3600, // Valid for 1 hour
      items: canonicalItems.map((i) => ({
        sku: i.itemId,
        name: i.name,
        quantity: i.quantity,
        unitPriceCents: Math.round(i.unitPrice * 100),
      })),
      nonce: crypto.randomUUID(),
    };

    const signedPass = Ed25519PassEngine.issueSignedPass(passPayload);

    // 4. Build OrderRecord
    const nowIso = new Date().toISOString();
    const ttl = currentEpoch + 7 * 86400; // 7 days in epoch seconds

    const orderRecord: OrderRecord = {
      orderId,
      pinCode,
      customerId: passPayload.customerId,
      ticketCode,
      isGroupOrder,
      ...(seatNote ? { seatNote } : {}),
      items: canonicalItems,
      subtotal: pricing.subtotal,
      discountAmount: Number((pricing.dynamicYieldDiscount + pricing.voucherDiscount).toFixed(2)),
      discountRate: pricing.effectiveDiscountRate,
      // Only a code that changed the price is kept on the order.
      ...(voucherApplied && promoCode ? { voucherCode: promoCode.toUpperCase() } : {}),
      serviceFee: pricing.serviceFee,
      total: pricing.total,
      loyaltyPointsEarned: pricing.loyaltyPointsEarned,
      pickupStationId: targetPod.id,
      pickupStationName: targetPod.name,
      counterNumber: '',
      walkTimeMins: targetPod.walkMins,
      qrPayload: signedPass.qrPayload,
      signatureBase64: signedPass.signatureBase64,
      status: 'RECEIVED',
      paymentStatus: 'PENDING',
      createdAt: nowIso,
      updatedAt: nowIso,
      ttl,
    };

    // 5. Atomic Stock Decrement & Order Creation (TransactWriteItems)
    const quantityById = new Map<string, number>();
    for (const item of canonicalItems) {
      quantityById.set(item.itemId, (quantityById.get(item.itemId) ?? 0) + item.quantity);
    }
    const itemQuantities = Object.fromEntries(quantityById);

    // The locker bay is claimed inside the same transaction. If another order
    // took the chosen bay a moment earlier, pick the next free one and retry.
    const triedBays = new Set<string>();
    try {
      for (let attempt = 0; ; attempt++) {
        orderRecord.counterNumber = await db.allocateLockerBay(targetPod.id, triedBays);
        try {
          await db.createOrderAtomic(orderRecord, itemQuantities);
          break;
        } catch (err) {
          if (err instanceof LockerTakenError && attempt < 5) {
            triedBays.add(err.bay);
            continue;
          }
          throw err;
        }
      }
    } catch (dbErr) {
      if (dbErr instanceof InsufficientStockError) {
        logger.log({ status: 409, error: 'Insufficient stock', dbOp: 'createOrderAtomic' });
        return NextResponse.json(
          {
            success: false,
            code: 'INSUFFICIENT_STOCK',
            error: 'Insufficient stock for one or more requested items',
            availableStock: dbErr.availableStock,
          },
          { status: 409 }
        );
      }
      throw dbErr;
    }

    logger.log({ status: 201, dbOp: 'createOrderAtomic' });

    return NextResponse.json(
      {
        success: true,
        message: 'Order created, Ed25519 pass cryptographically signed, express locker reserved',
        order: orderRecord,
        pricing,
      },
      { status: 201 }
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    logger.log({ status: 500, error: message });
    return NextResponse.json(
      { success: false, error: `Failed to process order creation: ${message}` },
      { status: 500 }
    );
  }
}

/**
 * GET /api/orders
 * Strictly protected by X-Vendor-Pin. Fans query GET /api/orders/history?ticketCode=...
 */
export async function GET(request: Request) {
  const requestId = generateRequestId();
  const logger = createRequestLogger({ requestId, route: '/api/orders', method: 'GET' });

  // Vendor PIN check
  const auth = validateVendorAuth(request);
  if (!auth.authenticated) {
    logger.log({ status: 401, error: auth.error });
    return NextResponse.json(
      { success: false, error: auth.error || 'Unauthorized: Missing or invalid X-Vendor-Pin' },
      { status: 401 }
    );
  }

  // The staff allowance is spent only by requests that carried the staff
  // PIN, so traffic without it cannot use up what the terminals need.
  const limit = staffRateLimiter.consume(request);
  if (!limit.allowed && limit.response) {
    logger.log({ status: 429, error: 'Rate limit exceeded' });
    return limit.response;
  }

  try {
    let ticketCode: string | null = null;
    try {
      const url = new URL(request.url);
      ticketCode = url.searchParams.get('ticketCode');
    } catch {
      ticketCode = null;
    }

    const orders = ticketCode ? await db.getOrders(ticketCode) : await db.getAllOrders();

    logger.log({ status: 200, dbOp: 'getOrders' });
    return NextResponse.json({
      success: true,
      count: orders.length,
      orders,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    logger.log({ status: 500, error: message });
    return NextResponse.json(
      { success: false, error: `Failed to fetch orders: ${message}` },
      { status: 500 }
    );
  }
}
