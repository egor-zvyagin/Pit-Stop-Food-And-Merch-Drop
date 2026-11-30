import { NextResponse } from 'next/server';
import { db } from '@/lib/db/client';
import { toHistoryOrder } from '@/lib/auth/orderAccess';
import { TicketCodeSchema } from '@/lib/validation/schemas';
import { createRateLimiter } from '@/lib/validation/rateLimit';
import { createRequestLogger, generateRequestId } from '@/lib/logger';

// Always run on request: these responses are live data and must never be
// frozen into the build.
export const dynamic = 'force-dynamic';

const rateLimiter = createRateLimiter('standard');

export async function GET(request: Request) {
  const requestId = generateRequestId();
  const logger = createRequestLogger({ requestId, route: '/api/orders/history', method: 'GET' });

  // Rate Limiting
  const limit = rateLimiter.consume(request);
  if (!limit.allowed && limit.response) {
    logger.log({ status: 429, error: 'Rate limit exceeded' });
    return limit.response;
  }

  try {
    let rawTicket: string | null = null;
    try {
      rawTicket = new URL(request.url).searchParams.get('ticketCode');
    } catch {
      rawTicket = null;
    }

    // There is no default ticket: without a valid code there is no history.
    const parsedTicket = TicketCodeSchema.safeParse(rawTicket ?? '');
    if (!parsedTicket.success) {
      logger.log({ status: 400, error: 'Missing or invalid ticketCode' });
      return NextResponse.json(
        { success: false, error: 'A ticket code is required, for example ?ticketCode=GP-1234-X' },
        { status: 400 }
      );
    }
    const ticketCode = parsedTicket.data;

    // A ticket code is printed on the ticket and is easy to guess, so the
    // history is built from a short list of named fields: never a collection
    // PIN, a signed pass or anything else a stored record happens to hold.
    const orders = (await db.getOrdersByTicket(ticketCode)).map(toHistoryOrder);

    logger.log({ status: 200, dbOp: 'getOrdersByTicket' });
    return NextResponse.json({
      success: true,
      ticketCode,
      count: orders.length,
      orders,
      data: orders,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    logger.log({ status: 500, error: message });
    return NextResponse.json(
      { success: false, error: `Failed to fetch order history: ${message}` },
      { status: 500 }
    );
  }
}
