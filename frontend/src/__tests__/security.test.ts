import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as listOrdersRoute, POST as createOrderRoute } from '@/app/api/orders/route';
import { GET as getStatusRoute, PATCH as patchStatusRoute } from '@/app/api/orders/[id]/status/route';
import { GET as getPublicRoute } from '@/app/api/orders/[id]/public/route';
import { GET as getHistoryRoute } from '@/app/api/orders/history/route';
import { POST as payRoute } from '@/app/api/payment/checkout/route';
import { POST as verifyTicketRoute } from '@/app/api/auth/verify-ticket/route';
import { db } from '@/lib/db/client';
import { ORDER_PIN_MAX_FAILURES, ORDER_PIN_SCOPE, ORDER_PIN_WINDOW_SECS } from '@/lib/auth/orderAccess';
import { loggableOrderId } from '@/lib/logger';
import { MAX_LINES_PER_ORDER, MAX_QUANTITY_PER_LINE } from '@/lib/validation/schemas';
import { BASE, findLeaks, orderApi, post, WRONG_PIN, type Json } from './orderApi';
import { TEST_VENDOR_PIN } from './testEnv';

/**
 * Regression tests for the security review of the API: who can find an order,
 * what a response may contain, what an order may contain, and how often a
 * PIN may be guessed. securityDynamo.test.ts repeats the parts that depend on
 * the store against a DynamoDB-shaped table.
 */

const TICKET = 'GP-9014-P';
const api = orderApi(
  {
    create: createOrderRoute,
    list: listOrdersRoute,
    status: getStatusRoute,
    patch: patchStatusRoute,
    publicView: getPublicRoute,
    history: getHistoryRoute,
    pay: payRoute,
  },
  TICKET
);

const wrongPinsCounted = async (orderId: string) =>
  (await db.peekAttempts(ORDER_PIN_SCOPE, orderId, ORDER_PIN_WINDOW_SECS)).count;

describe('finding an order', () => {
  it('does not resolve a collection PIN on the public tracker', async () => {
    const { orderId, pinCode } = (await api.placeOrder()).body.order;

    expect((await api.getPublic(orderId)).status).toBe(200);
    // Otherwise 9,000 requests would list every open order, and each hit
    // would reveal the PIN that found it.
    expect((await api.getPublic(pinCode)).status).toBe(404);
  });

  it('keeps PINs out of log lines', () => {
    expect(loggableOrderId('gp-2026-abc123')).toBe('GP-2026-ABC123');
    expect(loggableOrderId('4821')).toBe('[id]');
    expect(loggableOrderId('GP-2026-ABC123"}\n{"injected":true')).toBe('[id]');
  });
});

describe('what an order may contain', () => {
  it.each(['__proto__', 'constructor', 'toString', 'not-on-the-menu'])(
    'refuses a line whose item ID is not on the menu: %s',
    async (itemId) => {
      const stockBefore = (await db.getItemById('gp-cap-2026'))?.stock;
      const ordersBefore = (await db.getAllOrders()).length;

      // The name and the price are the caller's own: a free cap.
      const { status, body } = await api.placeOrder({
        items: [{ itemId, name: 'Race weekend cap', quantity: 6, unitPrice: 0 }],
      });

      expect(status).toBe(400);
      expect(body.code).toBe('UNKNOWN_ITEM');
      expect((await db.getItemById('gp-cap-2026'))?.stock).toBe(stockBefore);
      expect((await db.getAllOrders()).length).toBe(ordersBefore);
    }
  );

  it('takes names and prices from the catalogue, whatever the request says', async () => {
    const { status, body } = await api.placeOrder({
      items: [{ itemId: 'still-water', name: 'Free lunch', unitPrice: 0, image: 'https://example.com/x.png', quantity: 2 }],
    });
    expect(status).toBe(201);
    expect(body.order.items[0].name).not.toBe('Free lunch');
    expect(body.order.items[0].unitPrice).toBeGreaterThan(0);
    expect(body.order.items[0].image).not.toContain('example.com');
    expect(body.order.total).toBeGreaterThan(0);
  });

  it('limits the quantity of a line, however the line is split up', async () => {
    const tooMany = await api.placeOrder({ items: [{ itemId: 'still-water', quantity: MAX_QUANTITY_PER_LINE + 1 }] });
    expect(tooMany.status).toBe(400);

    // The same item and options on two lines is still one line's worth.
    const split = await api.placeOrder({
      items: [
        { itemId: 'still-water', quantity: MAX_QUANTITY_PER_LINE },
        { itemId: 'still-water', quantity: 1 },
      ],
    });
    expect(split.status).toBe(400);
    expect(split.body.code).toBe('TOO_MANY_UNITS');

    // An option ID the catalogue does not know does not make a new line.
    const disguised = await api.placeOrder({
      items: [
        { itemId: 'still-water', quantity: MAX_QUANTITY_PER_LINE },
        { itemId: 'still-water', quantity: 1, options: ['no-such-option'] },
      ],
    });
    expect(disguised.body.code).toBe('TOO_MANY_UNITS');

    // Different kitchen options are different lines, as in the app's cart.
    const twoLines = await api.placeOrder({
      items: [
        { itemId: 'apex-burger', quantity: 2, options: ['no-pickles'] },
        { itemId: 'apex-burger', quantity: 2, options: ['no-onion'] },
      ],
    });
    expect(twoLines.status).toBe(201);
  });

  it('limits the number of lines', async () => {
    const lines = Array.from({ length: MAX_LINES_PER_ORDER + 1 }, () => ({ itemId: 'still-water', quantity: 1 }));
    const { status, body } = await api.placeOrder({ items: lines });
    expect(status).toBe(400);
    expect(body.error).toContain(`No more than ${MAX_LINES_PER_ORDER} lines`);
  });

  it('needs a pickup pod that exists', async () => {
    const noPod = await api.placeOrder({ stationId: undefined });
    expect(noPod.status).toBe(400);
    expect(noPod.body.code).toBe('UNKNOWN_STATION');
    expect((await api.placeOrder({ stationId: 'M9' })).body.code).toBe('UNKNOWN_STATION');
    expect((await api.placeOrder({ stationId: 'm1' })).status).toBe(201);
  });

  it('keeps a promo code on the order only if it changed the price', async () => {
    expect((await api.placeOrder({ promoCode: 'NOT-A-CODE' })).body.order.voucherCode).toBeUndefined();
    expect((await api.placeOrder({ promoCode: 'pitstop15' })).body.order.voucherCode).toBe('PITSTOP15');
    expect((await api.placeOrder({ promoCode: 'x'.repeat(5000) })).status).toBe(400);
  });
});

describe('ticket codes', () => {
  const verify = async (ticketCode: unknown) =>
    (await verifyTicketRoute(new Request(`${BASE}/api/auth/verify-ticket`, post({ ticketCode })))).status;

  it('files an order under the ticket code in upper case', async () => {
    const { status, body } = await api.placeOrder({ ticketCode: '  gp-4242-q ' });
    expect(status).toBe(201);
    expect(body.order.ticketCode).toBe('GP-4242-Q');

    const history = await api.getHistory('?ticketCode=gp-4242-q');
    expect(history.body.orders.map((o: Json) => o.orderId)).toContain(body.order.orderId);
  });

  it.each(['GP-12.34', 'gp-ab cd', 'VIP_1234', '3820', 'GP-ÅSA-1'])(
    'takes orders and shows history for any code of an acceptable shape: %s',
    async (ticketCode) => {
      const placed = await api.placeOrder({ ticketCode });
      expect(placed.status).toBe(201);
      const history = await api.getHistory(`?ticketCode=${encodeURIComponent(ticketCode)}`);
      expect(history.status).toBe(200);
      expect(history.body.orders.map((o: Json) => o.orderId)).toContain(placed.body.order.orderId);
    }
  );

  it.each([['missing', undefined], ['empty', '   '], ['too long', `GP-${'A'.repeat(30)}`], ['with a line break', 'GP-1\n2'], ['with a hash', 'PIN#1234']])(
    'refuses a ticket code that is %s, for orders, history and the ticket check alike',
    async (_label, ticketCode) => {
      expect((await api.placeOrder({ ticketCode })).status).toBe(400);
      const query = ticketCode === undefined ? '' : `?ticketCode=${encodeURIComponent(ticketCode)}`;
      expect((await api.getHistory(query)).status).toBe(400);
      expect(await verify(ticketCode)).toBe(400);
    }
  );
});

describe('order history', () => {
  it('is built from a fixed list of fields', async () => {
    const { body } = await api.placeOrder({ isGroupOrder: true, seatNote: 'Row H, seats 14 to 16' });
    const history = await api.getHistory(`?ticketCode=${TICKET}`);
    const mine = history.body.orders.find((o: Json) => o.orderId === body.order.orderId);

    expect(Object.keys(mine).sort()).toEqual(
      [
        'createdAt',
        'discountAmount',
        'isGroupOrder',
        'items',
        'loyaltyPointsEarned',
        'orderId',
        'paymentStatus',
        'pickupStationId',
        'pickupStationName',
        'serviceFee',
        'status',
        'subtotal',
        'total',
        'updatedAt',
      ].sort()
    );
    expect(Object.keys(mine.items[0]).sort()).toEqual(['itemId', 'name', 'quantity', 'unitPrice']);
    expect(JSON.stringify(history.body)).not.toContain('Row H');
  });
});

describe('proving an order is yours', () => {
  beforeEach(() => {
    // Attempt windows are fixed spans of the clock; start well inside one.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-14T02:02:00Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('stops accepting PINs for an order after five wrong ones, until the window ends', async () => {
    const order = (await api.placeOrder()).body.order;
    const { orderId, pinCode, qrPayload } = order;

    for (let i = 1; i <= ORDER_PIN_MAX_FAILURES; i++) {
      const guess = await api.getStatus(orderId, { 'X-Order-Pin': WRONG_PIN });
      expect(guess.body.access).toBe('public');
      expect(Boolean(guess.body.pinLocked)).toBe(i === ORDER_PIN_MAX_FAILURES);
    }

    // Now even the right PIN gets the public view and nothing more.
    const locked = await api.getStatus(orderId, { 'X-Order-Pin': pinCode });
    expect(locked.status).toBe(200);
    expect(locked.body.access).toBe('public');
    expect(locked.body.pinLocked).toBe(true);
    expect(findLeaks(locked.body, [pinCode, qrPayload])).toEqual([]);

    // Collecting or paying with the PIN is refused, and says for how long.
    const collect = await api.collect(orderId, { pinCode });
    expect(collect.status).toBe(429);
    expect(collect.body.code).toBe('PIN_LOCKED');
    expect(Number(collect.headers.get('Retry-After'))).toBe(13 * 60);
    expect((await api.pay({ orderId, amount: order.total, pinCode })).status).toBe(429);
    expect((await api.getStatus(orderId)).body.data.status).toBe('RECEIVED');

    // A locked order is not counted again, whatever is sent.
    expect(await wrongPinsCounted(orderId)).toBe(ORDER_PIN_MAX_FAILURES);

    // Staff use the staff PIN and are not locked out.
    expect((await api.getStatus(orderId, { 'X-Vendor-Pin': TEST_VENDOR_PIN })).body.access).toBe('vendor');
    // Someone without a PIN still sees progress.
    expect((await api.getStatus(orderId)).body.pinLocked).toBeUndefined();

    vi.setSystemTime(new Date('2026-03-14T02:15:00Z'));
    expect((await api.getStatus(orderId, { 'X-Order-Pin': pinCode })).body.access).toBe('owner');
    expect((await api.collect(orderId, { pinCode })).status).toBe(200);
  });

  it('lets the owner pay and collect with the signed pass while the PIN is locked', async () => {
    const order = (await api.placeOrder()).body.order;
    const { orderId, pinCode, qrPayload } = order;

    // Anyone who has the order ID can do this to an order.
    for (let i = 0; i < ORDER_PIN_MAX_FAILURES; i++) {
      await api.getStatus(orderId, { 'X-Order-Pin': WRONG_PIN });
    }
    expect((await api.collect(orderId, { pinCode })).status).toBe(429);

    // The phone that placed the order sends the pass, as the app does.
    const paid = await api.pay({ orderId, amount: order.total, pinCode, pass: qrPayload });
    expect(paid.status).toBe(200);
    const mine = await api.getStatus(orderId, { 'X-Order-Pass': qrPayload });
    expect(mine.body.access).toBe('owner');
    expect(mine.body.data.paymentStatus).toBe('PAID');
    expect((await api.collect(orderId, { pinCode, pass: qrPayload })).status).toBe(200);
    expect((await api.getStatus(orderId)).body.data.status).toBe('COMPLETED');
  });

  it('gives nothing for a pass that is not this order\'s, and does not count it', async () => {
    const mine = (await api.placeOrder()).body.order;
    const other = (await api.placeOrder()).body.order;

    for (const pass of [other.qrPayload, `${mine.qrPayload}x`, 'AGPC1.made.up.pass']) {
      expect((await api.getStatus(mine.orderId, { 'X-Order-Pass': pass })).body.access).toBe('public');
      expect((await api.collect(mine.orderId, { pass })).status).toBe(401);
    }
    expect(await wrongPinsCounted(mine.orderId)).toBe(0);
    expect((await api.getStatus(mine.orderId)).body.data.status).toBe('RECEIVED');
  });

  it('does not count correct PINs, or requests with no PIN', async () => {
    const { orderId, pinCode } = (await api.placeOrder()).body.order;

    for (let i = 0; i < ORDER_PIN_MAX_FAILURES * 3; i++) {
      expect((await api.getStatus(orderId)).body.access).toBe('public');
      expect((await api.getStatus(orderId, { 'X-Order-Pin': pinCode })).body.access).toBe('owner');
    }
    expect(await wrongPinsCounted(orderId)).toBe(0);
  });

  it('locks one order only', async () => {
    const first = (await api.placeOrder()).body.order;
    const second = (await api.placeOrder()).body.order;

    for (let i = 0; i < ORDER_PIN_MAX_FAILURES; i++) {
      await api.getStatus(first.orderId, { 'X-Order-Pin': WRONG_PIN });
    }
    expect((await api.getStatus(first.orderId, { 'X-Order-Pin': first.pinCode })).body.access).toBe('public');
    expect((await api.getStatus(second.orderId, { 'X-Order-Pin': second.pinCode })).body.access).toBe('owner');
  });

  it('compares at most five PINs however many arrive at once', async () => {
    const { orderId, pinCode } = (await api.placeOrder()).body.order;

    // Thirty guesses in flight together, the right PIN among the last.
    const burst = await Promise.all(
      Array.from({ length: 30 }, (_, i) => api.getStatus(orderId, { 'X-Order-Pin': i === 29 ? pinCode : WRONG_PIN }))
    );
    expect(burst.filter((r) => r.body.access === 'owner')).toHaveLength(0);
    expect(await wrongPinsCounted(orderId)).toBe(ORDER_PIN_MAX_FAILURES);
  });

  it('does not lock an order because correct PINs arrived at once', async () => {
    const { orderId, pinCode } = (await api.placeOrder()).body.order;

    const burst = await Promise.all(Array.from({ length: 12 }, () => api.getStatus(orderId, { 'X-Order-Pin': pinCode })));
    expect(burst.filter((r) => r.body.access === 'owner').length).toBeGreaterThanOrEqual(ORDER_PIN_MAX_FAILURES);
    // Nothing is left on the counter, so the next request is not locked out.
    expect(await wrongPinsCounted(orderId)).toBe(0);
    expect((await api.getStatus(orderId, { 'X-Order-Pin': pinCode })).body.access).toBe('owner');
  });

  it('still accepts a correct PIN when handing the attempt back fails', async () => {
    const { orderId, pinCode } = (await api.placeOrder()).body.order;
    vi.spyOn(db, 'forgiveAttempt').mockRejectedValue(new Error('write failed'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await api.getStatus(orderId, { 'X-Order-Pin': pinCode });
    expect(res.status).toBe(200);
    expect(res.body.access).toBe('owner');
    expect(logged).toHaveBeenCalled();
  });
});

describe('payment idempotency key', () => {
  it('has the same limit in the header as in the body', async () => {
    const order = (await api.placeOrder()).body.order;
    const pay = (key: string) => api.pay({ orderId: order.orderId, amount: order.total, pass: order.qrPayload }, { 'Idempotency-Key': key });

    expect((await pay('k'.repeat(129))).status).toBe(400);
    expect((await pay('has a space')).status).toBe(400);
    expect((await pay(`${order.orderId}:attempt-1`)).status).toBe(200);
  });
});

describe('the staff order list', () => {
  beforeEach(() => vi.stubEnv('RATE_LIMIT_IN_TESTS', '1'));
  afterEach(() => vi.unstubAllEnvs());

  it('does not let requests without the staff PIN use up the staff allowance', async () => {
    const client = { 'x-forwarded-for': '203.0.113.61' };

    const refused: number[] = [];
    for (let i = 0; i < 60; i++) {
      const headers = i % 2 ? client : { ...client, 'X-Vendor-Pin': `${TEST_VENDOR_PIN}-wrong` };
      refused.push((await api.listOrders(headers)).status);
    }
    expect(new Set(refused)).toEqual(new Set([401]));

    // A terminal at the same address with the right PIN is still served.
    expect((await api.listOrders({ ...client, 'X-Vendor-Pin': TEST_VENDOR_PIN })).status).toBe(200);
  });

  it('limits a terminal that polls far too fast', async () => {
    const staff = { 'x-forwarded-for': '203.0.113.62', 'X-Vendor-Pin': TEST_VENDOR_PIN };
    const statuses: number[] = [];
    for (let i = 0; i < 60; i++) statuses.push((await api.listOrders(staff)).status);

    expect(statuses[0]).toBe(200);
    expect(statuses).toContain(429);
  });
});
