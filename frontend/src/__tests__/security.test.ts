import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as listOrdersRoute, POST as createOrderRoute } from '@/app/api/orders/route';
import { GET as getStatusRoute, PATCH as patchStatusRoute } from '@/app/api/orders/[id]/status/route';
import { GET as getPublicRoute } from '@/app/api/orders/[id]/public/route';
import { GET as getHistoryRoute } from '@/app/api/orders/history/route';
import { POST as payRoute } from '@/app/api/payment/checkout/route';
import { GET as getLockersRoute } from '@/app/api/stations/lockers/route';
import { POST as restockRoute } from '@/app/api/inventory/restock/route';
import { PATCH as setFlagRoute } from '@/app/api/circuit/status/route';
import { db } from '@/lib/db/client';
import { ORDER_PIN_MAX_FAILURES, ORDER_PIN_WINDOW_SECS, resolveOrderAccess } from '@/lib/auth/orderAccess';
import { loggableOrderId } from '@/lib/logger';
import { MAX_LINES_PER_ORDER, MAX_QUANTITY_PER_LINE } from '@/lib/validation/schemas';
import { createFakeTable, useFakeTable, type FakeTable } from './fakeDynamo';
import { TEST_VENDOR_PIN } from './testEnv';

/**
 * Regression tests for the security review of the API: who can find an order,
 * what a response may contain, what an order may contain, and how often a
 * PIN may be guessed.
 */

const BASE = 'http://localhost:3000';
const TICKET = 'GP-9014-P';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type OrderRoutes = {
  create: typeof createOrderRoute;
  status: typeof getStatusRoute;
  patch: typeof patchStatusRoute;
  publicView: typeof getPublicRoute;
  history: typeof getHistoryRoute;
  pay: typeof payRoute;
  list: typeof listOrdersRoute;
};

const routes: OrderRoutes = {
  create: createOrderRoute,
  status: getStatusRoute,
  patch: patchStatusRoute,
  publicView: getPublicRoute,
  history: getHistoryRoute,
  pay: payRoute,
  list: listOrdersRoute,
};

function post(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) };
}

async function placeOrder(overrides: Json = {}, r: OrderRoutes = routes) {
  const res = await r.create(
    new Request(
      `${BASE}/api/orders`,
      post({ items: [{ itemId: 'still-water', quantity: 1 }], stationId: 'M1', ticketCode: TICKET, ...overrides })
    )
  );
  return { status: res.status, body: (await res.json()) as Json };
}

async function getStatus(id: string, headers: Record<string, string> = {}, r: OrderRoutes = routes) {
  const res = await r.status(new Request(`${BASE}/api/orders/${id}/status`, { headers }), {
    params: Promise.resolve({ id }),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

async function collect(id: string, pin: string, r: OrderRoutes = routes) {
  return r.patch(
    new Request(`${BASE}/api/orders/${id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Order-Pin': pin },
      body: JSON.stringify({ status: 'COMPLETED' }),
    }),
    { params: Promise.resolve({ id }) }
  );
}

async function getPublic(id: string, r: OrderRoutes = routes) {
  const res = await r.publicView(new Request(`${BASE}/api/orders/${id}/public`), { params: Promise.resolve({ id }) });
  return { status: res.status, body: (await res.json()) as Json };
}

async function getHistory(query: string, r: OrderRoutes = routes) {
  const res = await r.history(new Request(`${BASE}/api/orders/history${query}`));
  return { status: res.status, body: (await res.json()) as Json };
}

/** A PIN that can never be the right one: real PINs run from 1000 to 9999. */
const WRONG_PIN = '0000';

/**
 * Walks a response body and lists everything that must not be in it: table
 * or index key attributes, and the given secret values wherever they appear.
 */
function findLeaks(value: unknown, secrets: string[], path = '$'): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry, i) => findLeaks(entry, secrets, `${path}[${i}]`));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, entry]) => [
      ...(/^(PK|SK|GSI\d+(PK|SK))$/.test(key) ? [`${path}.${key} is a key attribute`] : []),
      ...findLeaks(entry, secrets, `${path}.${key}`),
    ]);
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const text = String(value);
    if (text.includes('PIN#')) return [`${path} holds a PIN index key`];
    if (secrets.some((secret) => text === secret || (secret.length > 8 && text.includes(secret)))) {
      return [`${path} holds a secret`];
    }
  }
  return [];
}

describe('finding an order', () => {
  it('does not resolve a collection PIN on the public tracker', async () => {
    const { body } = await placeOrder();
    const { orderId, pinCode } = body.order;

    expect((await getPublic(orderId)).status).toBe(200);
    // Otherwise 9,000 requests would list every open order, and each hit
    // would reveal the PIN that found it.
    expect((await getPublic(pinCode)).status).toBe(404);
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
      const { status, body } = await placeOrder({
        items: [{ itemId, name: 'Race weekend cap', quantity: 6, unitPrice: 0 }],
      });

      expect(status).toBe(400);
      expect(body.code).toBe('UNKNOWN_ITEM');
      expect((await db.getItemById('gp-cap-2026'))?.stock).toBe(stockBefore);
      expect((await db.getAllOrders()).length).toBe(ordersBefore);
    }
  );

  it('takes names and prices from the catalogue, whatever the request says', async () => {
    const { status, body } = await placeOrder({
      items: [{ itemId: 'still-water', name: 'Free lunch', unitPrice: 0, image: 'https://example.com/x.png', quantity: 2 }],
    });
    expect(status).toBe(201);
    expect(body.order.items[0].name).not.toBe('Free lunch');
    expect(body.order.items[0].unitPrice).toBeGreaterThan(0);
    expect(body.order.items[0].image).not.toContain('example.com');
    expect(body.order.total).toBeGreaterThan(0);
  });

  it('limits the quantity of a line and the number of lines', async () => {
    const tooMany = await placeOrder({ items: [{ itemId: 'still-water', quantity: MAX_QUANTITY_PER_LINE + 1 }] });
    expect(tooMany.status).toBe(400);

    const lines = Array.from({ length: MAX_LINES_PER_ORDER + 1 }, () => ({ itemId: 'still-water', quantity: 1 }));
    expect((await placeOrder({ items: lines })).status).toBe(400);
  });

  it('needs a ticket code and a pickup pod that exists', async () => {
    expect((await placeOrder({ ticketCode: undefined })).status).toBe(400);
    expect((await placeOrder({ ticketCode: 'not a ticket' })).status).toBe(400);

    const noPod = await placeOrder({ stationId: undefined });
    expect(noPod.status).toBe(400);
    expect(noPod.body.code).toBe('UNKNOWN_STATION');
    expect((await placeOrder({ stationId: 'M9' })).body.code).toBe('UNKNOWN_STATION');
  });

  it('files an order under the ticket code in upper case', async () => {
    const { status, body } = await placeOrder({ ticketCode: '  gp-4242-q ' });
    expect(status).toBe(201);
    expect(body.order.ticketCode).toBe('GP-4242-Q');

    const history = await getHistory('?ticketCode=gp-4242-q');
    expect(history.body.orders.map((o: Json) => o.orderId)).toContain(body.order.orderId);
  });

  it('keeps a promo code on the order only if it changed the price', async () => {
    expect((await placeOrder({ promoCode: 'NOT-A-CODE' })).body.order.voucherCode).toBeUndefined();
    expect((await placeOrder({ promoCode: 'pitstop15' })).body.order.voucherCode).toBe('PITSTOP15');
    expect((await placeOrder({ promoCode: 'x'.repeat(5000) })).status).toBe(400);
  });
});

describe('order history', () => {
  it('needs a ticket code: there is no default ticket', async () => {
    expect((await getHistory('')).status).toBe(400);
    expect((await getHistory('?ticketCode=')).status).toBe(400);
  });

  it('is built from a fixed list of fields', async () => {
    const { body } = await placeOrder({ isGroupOrder: true, seatNote: 'Row H, seats 14 to 16' });
    const history = await getHistory(`?ticketCode=${TICKET}`);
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

describe('guessing a collection PIN', () => {
  beforeEach(() => {
    // Attempt windows are fixed spans of the clock; start well inside one.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-14T02:02:00Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('stops accepting PINs for an order after five wrong ones, then recovers', async () => {
    const { body } = await placeOrder();
    const { orderId, pinCode, qrPayload } = body.order;

    for (let i = 1; i <= ORDER_PIN_MAX_FAILURES; i++) {
      const guess = await getStatus(orderId, { 'X-Order-Pin': WRONG_PIN });
      expect(guess.body.access).toBe('public');
      expect(Boolean(guess.body.pinLocked)).toBe(i === ORDER_PIN_MAX_FAILURES);
    }

    // Now even the right PIN gets the public view and nothing more.
    const locked = await getStatus(orderId, { 'X-Order-Pin': pinCode });
    expect(locked.status).toBe(200);
    expect(locked.body.access).toBe('public');
    expect(locked.body.pinLocked).toBe(true);
    expect(findLeaks(locked.body, [pinCode, qrPayload])).toEqual([]);

    // Collecting or paying with the PIN is refused until the window ends.
    const collectRes = await collect(orderId, pinCode);
    expect(collectRes.status).toBe(429);
    expect((await collectRes.json()).code).toBe('PIN_LOCKED');
    expect(Number(collectRes.headers.get('Retry-After'))).toBeGreaterThan(0);

    const payRes = await payRoute(
      new Request(`${BASE}/api/payment/checkout`, post({ orderId, amount: body.order.total, pinCode }))
    );
    expect(payRes.status).toBe(429);
    expect((await getStatus(orderId)).body.data.status).toBe('RECEIVED');

    // Staff use the staff PIN and are not locked out.
    const staff = await getStatus(orderId, { 'X-Vendor-Pin': TEST_VENDOR_PIN });
    expect(staff.body.access).toBe('vendor');

    // Someone without a PIN still sees progress.
    expect((await getStatus(orderId)).body.pinLocked).toBeUndefined();

    vi.setSystemTime(Date.now() + ORDER_PIN_WINDOW_SECS * 1000);
    expect((await getStatus(orderId, { 'X-Order-Pin': pinCode })).body.access).toBe('owner');
    expect((await collect(orderId, pinCode)).status).toBe(200);
  });

  it('does not count correct PINs, or requests with no PIN', async () => {
    const { body } = await placeOrder();
    const { orderId, pinCode } = body.order;

    for (let i = 0; i < ORDER_PIN_MAX_FAILURES * 3; i++) {
      expect((await getStatus(orderId)).body.access).toBe('public');
      expect((await getStatus(orderId, { 'X-Order-Pin': pinCode })).body.access).toBe('owner');
    }
    expect((await db.peekAttempts('ORDERPIN', orderId, ORDER_PIN_WINDOW_SECS)).count).toBe(0);
  });

  it('locks one order only', async () => {
    const first = (await placeOrder()).body.order;
    const second = (await placeOrder()).body.order;

    for (let i = 0; i < ORDER_PIN_MAX_FAILURES; i++) {
      await getStatus(first.orderId, { 'X-Order-Pin': WRONG_PIN });
    }
    expect((await getStatus(first.orderId, { 'X-Order-Pin': first.pinCode })).body.access).toBe('public');
    expect((await getStatus(second.orderId, { 'X-Order-Pin': second.pinCode })).body.access).toBe('owner');
  });

  it('counts a guess before comparing it, so a burst cannot outrun the limit', async () => {
    const order = { orderId: 'GP-2026-BURST1', pinCode: '4821' };
    // Every request in a burst reads the count before any other has written.
    vi.spyOn(db, 'peekAttempts').mockResolvedValue({ count: 0, retryAfterSecs: 60, windowKey: 'stale' });

    const guess = (pin: string) =>
      resolveOrderAccess(new Request(`${BASE}/x`, { headers: { 'X-Order-Pin': pin } }), order);

    for (let i = 0; i < ORDER_PIN_MAX_FAILURES; i++) {
      expect((await guess(WRONG_PIN)).access).toBe('public');
    }
    // The sixth is refused without being compared, although it is correct.
    expect(await guess(order.pinCode)).toMatchObject({ access: 'public', pinLocked: true });
  });
});

describe('staff routes', () => {
  beforeEach(() => vi.stubEnv('RATE_LIMIT_IN_TESTS', '1'));
  afterEach(() => vi.unstubAllEnvs());

  const calls: Array<[string, (headers: Record<string, string>) => Promise<Response>]> = [
    ['GET /api/orders', (headers) => listOrdersRoute(new Request(`${BASE}/api/orders`, { headers }))],
    ['GET /api/stations/lockers', (headers) => getLockersRoute(new Request(`${BASE}/api/stations/lockers?stationId=M1`, { headers }))],
    [
      'POST /api/inventory/restock',
      (headers) => restockRoute(new Request(`${BASE}/api/inventory/restock`, post({ mode: 'flash_drop' }, headers))),
    ],
    [
      'PATCH /api/circuit/status',
      (headers) =>
        setFlagRoute(
          new Request(`${BASE}/api/circuit/status`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify({}),
          })
        ),
    ],
  ];

  it.each(calls)('%s limits wrong staff PINs before it checks them', async (name, call) => {
    const client = { 'x-forwarded-for': `203.0.113.${calls.findIndex(([n]) => n === name) + 60}` };
    const wrong = { ...client, 'X-Vendor-Pin': `${TEST_VENDOR_PIN}-wrong` };

    const statuses: number[] = [];
    for (let i = 0; i < 45; i++) statuses.push((await call(wrong)).status);

    expect(statuses[0]).toBe(401);
    expect(statuses).toContain(429);
    // The limit applies to the client, whatever PIN it sends next.
    const last = statuses.lastIndexOf(429);
    expect(last).toBeGreaterThan(statuses.indexOf(401));
  });
});

describe('with DynamoDB as the store', () => {
  let table: FakeTable;
  let r: OrderRoutes;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-14T02:02:00Z') });
    table = createFakeTable();
    useFakeTable(table);
    const [orders, status, publicView, history, pay] = await Promise.all([
      import('@/app/api/orders/route'),
      import('@/app/api/orders/[id]/status/route'),
      import('@/app/api/orders/[id]/public/route'),
      import('@/app/api/orders/history/route'),
      import('@/app/api/payment/checkout/route'),
    ]);
    r = {
      create: orders.POST,
      list: orders.GET,
      status: status.GET,
      patch: status.PATCH,
      publicView: publicView.GET,
      history: history.GET,
      pay: pay.POST,
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock('@aws-sdk/lib-dynamodb');
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('never lets a key attribute or a secret out of a response it should not be in', async () => {
    const placed = await placeOrder({ isGroupOrder: true, seatNote: 'Row H' }, r);
    expect(placed.status).toBe(201);
    const { orderId, pinCode, qrPayload, signatureBase64 } = placed.body.order;
    const secrets = [pinCode, qrPayload, signatureBase64];

    // The stored item is why this matters: its index key spells out the PIN.
    const stored = table.get(`ORDER#${orderId}`, 'METADATA');
    expect(stored?.GSI2PK).toBe(`PIN#${pinCode}`);
    expect(stored?.GSI1PK).toBe(`TICKET#${TICKET}`);

    const history = await getHistory(`?ticketCode=${TICKET}`, r);
    expect(history.body.orders.map((o: Json) => o.orderId)).toContain(orderId);
    expect(findLeaks(history.body, secrets)).toEqual([]);

    expect(findLeaks((await getPublic(orderId, r)).body, secrets)).toEqual([]);
    expect(findLeaks((await getStatus(orderId, {}, r)).body, secrets)).toEqual([]);
    expect(findLeaks(placed.body, [])).toEqual([]);

    // The owner and staff may see the PIN, but still no key attributes.
    const owner = await getStatus(orderId, { 'X-Order-Pin': pinCode }, r);
    expect(owner.body.data.pinCode).toBe(pinCode);
    expect(findLeaks(owner.body, [])).toEqual([]);

    const staffList = await r.list(new Request(`${BASE}/api/orders`, { headers: { 'X-Vendor-Pin': TEST_VENDOR_PIN } }));
    const staffBody = (await staffList.json()) as Json;
    expect(staffBody.orders.find((o: Json) => o.orderId === orderId).pinCode).toBe(pinCode);
    expect(findLeaks(staffBody, [])).toEqual([]);
  });

  it('counts wrong PINs in the table, and hands a correct one back', async () => {
    const { orderId, pinCode } = (await placeOrder({}, r)).body.order;
    const counter = () => table.all().find((item) => String(item.PK).startsWith(`ATTEMPTS#ORDERPIN#${orderId}#`));

    expect((await getStatus(orderId, { 'X-Order-Pin': pinCode }, r)).body.access).toBe('owner');
    expect(counter()?.failures).toBe(0);

    for (let i = 0; i < ORDER_PIN_MAX_FAILURES; i++) {
      await getStatus(orderId, { 'X-Order-Pin': WRONG_PIN }, r);
    }
    expect(counter()?.failures).toBe(ORDER_PIN_MAX_FAILURES);
    // The counter removes itself by TTL after its window.
    expect(Number(counter()?.ttl)).toBeGreaterThan(Date.now() / 1000);

    const locked = await getStatus(orderId, { 'X-Order-Pin': pinCode }, r);
    expect(locked.body.access).toBe('public');
    expect(locked.body.pinLocked).toBe(true);
    // A locked order is not compared or counted again.
    expect(counter()?.failures).toBe(ORDER_PIN_MAX_FAILURES);

    expect((await collect(orderId, pinCode, r)).status).toBe(429);

    vi.setSystemTime(Date.now() + ORDER_PIN_WINDOW_SECS * 1000);
    expect((await getStatus(orderId, { 'X-Order-Pin': pinCode }, r)).body.access).toBe('owner');
    expect((await collect(orderId, pinCode, r)).status).toBe(200);
  });
});
