import { NextResponse } from 'next/server';
import { db } from '@/lib/db/client';
import { isVendorRequest, resolveOrderAccess } from '@/lib/auth/orderAccess';
import { CheckoutSchema } from '@/lib/validation/schemas';
import { createRateLimiter } from '@/lib/validation/rateLimit';
import { createRequestLogger, generateRequestId } from '@/lib/logger';

// Always run on request: these responses are live data and must never be
// frozen into the build.
export const dynamic = 'force-dynamic';

const rateLimiter = createRateLimiter('orders');


export async function POST(request: Request) {
  const requestId = generateRequestId();
  const logger = createRequestLogger({ requestId, route: '/api/payment/checkout', method: 'POST' });

  // Rate Limiting
  const limit = rateLimiter.consume(request);
  if (!limit.allowed && limit.response) {
    logger.log({ status: 429, error: 'Rate limit exceeded' });
    return limit.response;
  }

  try {
    // 1. Idempotency key from header or body
    const headerIdempotencyKey =
      request.headers.get('idempotency-key') ||
      request.headers.get('Idempotency-Key');

    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      logger.log({ status: 400, error: 'Invalid JSON request body' });
      return NextResponse.json(
        { success: false, error: 'Invalid JSON request body' },
        { status: 400 }
      );
    }

    const parsed = CheckoutSchema.safeParse(rawBody);
    if (!parsed.success) {
      const errorMsg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', ');
      logger.log({ status: 400, error: errorMsg });
      return NextResponse.json(
        { success: false, error: errorMsg, details: parsed.error.issues },
        { status: 400 }
      );
    }

    const {
      orderId,
      method,
      paymentMethod: aliasMethod,
      amount,
      currency = 'AUD',
      pointsRedeemed = 0,
      idempotencyKey: bodyIdempotencyKey,
      pinCode: bodyPin,
      pass: bodyPass,
    } = parsed.data;

    const resolvedMethod = method || aliasMethod || 'apple_pay';
    const idempotencyKey = headerIdempotencyKey || bodyIdempotencyKey;
    // The key becomes part of a database key, so the header gets the same
    // limit the schema puts on the body field.
    if (idempotencyKey && !/^[\x21-\x7e]{1,128}$/.test(idempotencyKey)) {
      logger.log({ status: 400, error: 'Invalid idempotency key' });
      return NextResponse.json(
        { success: false, error: 'Idempotency-Key must be 1 to 128 printable characters with no spaces' },
        { status: 400 }
      );
    }

    // 2. Validate order exists. Only staff may address an order by its PIN.
    const vendor = isVendorRequest(request);
    const order =
      (await db.getOrderById(orderId)) || (vendor ? await db.getOrderByPin(orderId) : undefined);
    if (!order) {
      logger.log({ status: 404, error: 'Order not found' });
      return NextResponse.json(
        { success: false, error: `Order '${orderId}' not found in database` },
        { status: 404 }
      );
    }

    // An order ID alone must not be enough to mark an order as paid: the
    // caller has to hold the order's signed pass, its collection PIN or the
    // staff PIN.
    const caller = await resolveOrderAccess(request, order, { pin: bodyPin, pass: bodyPass }, vendor);
    if (caller.pinLocked) {
      const retryAfterSecs = caller.retryAfterSecs ?? 60;
      logger.log({ status: 429, error: 'Order PIN locked' });
      return NextResponse.json(
        {
          success: false,
          code: 'PIN_LOCKED',
          error: 'Too many wrong PINs for this order. Try again later.',
          retryAfterSeconds: retryAfterSecs,
        },
        { status: 429, headers: { 'Retry-After': String(retryAfterSecs) } }
      );
    }
    if (caller.access === 'public') {
      logger.log({ status: 401, error: 'Missing or invalid order PIN' });
      return NextResponse.json(
        { success: false, error: 'Unauthorized: this order\'s pass or collection PIN is required' },
        { status: 401 }
      );
    }

    // A retried request with the same key gets the first answer back. Keys
    // are stored in the database, scoped to the order, so every server
    // instance sees them.
    if (idempotencyKey) {
      const cached = await db.getIdempotentResponse(`PAYMENT#${order.orderId}`, idempotencyKey);
      if (cached) {
        logger.log({ status: cached.statusCode, dbOp: 'idempotent-replay' });
        return NextResponse.json(cached.payload, { status: cached.statusCode });
      }
    }

    // 3. Update order payment status to PAID
    await db.updateOrderPaymentStatus(order.orderId, 'PAID');

    // 4. Generate authorized transaction response
    const transactionId = `TXN-GP-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
    const responsePayload = {
      success: true,
      message: 'Payment authorized successfully',
      data: {
        transactionId,
        orderId: order.orderId,
        amountCharged: amount,
        currency,
        paymentMethod: resolvedMethod,
        pointsRedeemed,
        status: 'PAID',
        receiptNumber: `REC-${Date.now().toString().slice(-6)}`,
        timestamp: new Date().toISOString(),
      },
    };

    if (idempotencyKey) {
      const saved = await db.saveIdempotentResponse(`PAYMENT#${order.orderId}`, idempotencyKey, {
        statusCode: 200,
        payload: responsePayload,
      });
      logger.log({ status: saved.statusCode, dbOp: 'updateOrderPaymentStatus' });
      return NextResponse.json(saved.payload, { status: saved.statusCode });
    }

    logger.log({ status: 200, dbOp: 'updateOrderPaymentStatus' });
    return NextResponse.json(responsePayload, { status: 200 });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    logger.log({ status: 500, error: message });
    return NextResponse.json(
      { success: false, error: `Payment authorization failed: ${message}` },
      { status: 500 }
    );
  }
}
