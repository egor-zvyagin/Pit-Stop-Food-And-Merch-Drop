import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeTable, useFakeTable, type FakeTable } from './fakeDynamo';
import { findLeaks, orderApi, WRONG_PIN, type Json } from './orderApi';
import { TEST_VENDOR_PIN } from './testEnv';

/**
 * The security rules again, on the DynamoDB code path. The table is a
 * stand-in (see fakeDynamo.ts) that stores items exactly as the app writes
 * them, key and index attributes included, which is where the collection PIN
 * used to leak from.
 *
 * Nothing from the app is imported at the top of this file: its modules are
 * loaded inside each test, after the stand-in table is installed, so no code
 * here can hold a client for a real table.
 */

const TICKET = 'GP-9014-P';
const MAX_FAILURES = 5;
const WINDOW_SECS = 15 * 60;

describe('with DynamoDB as the store', () => {
  let table: FakeTable;
  let api: ReturnType<typeof orderApi>;

  beforeEach(async () => {
    // Attempt windows are fixed spans of the clock; start well inside one.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-14T02:02:00Z') });
    table = createFakeTable();
    useFakeTable(table);
    const [orders, status, publicView, history, pay, access] = await Promise.all([
      import('@/app/api/orders/route'),
      import('@/app/api/orders/[id]/status/route'),
      import('@/app/api/orders/[id]/public/route'),
      import('@/app/api/orders/history/route'),
      import('@/app/api/payment/checkout/route'),
      import('@/lib/auth/orderAccess'),
    ]);
    // The limits asserted below are the ones the app runs with.
    expect([access.ORDER_PIN_MAX_FAILURES, access.ORDER_PIN_WINDOW_SECS]).toEqual([MAX_FAILURES, WINDOW_SECS]);
    api = orderApi(
      {
        create: orders.POST,
        list: orders.GET,
        status: status.GET,
        patch: status.PATCH,
        publicView: publicView.GET,
        history: history.GET,
        pay: pay.POST,
      },
      TICKET
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock('@aws-sdk/lib-dynamodb');
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  const pinCounter = (orderId: string) =>
    table.all().find((item) => String(item.PK).startsWith(`ATTEMPTS#ORDERPIN#${orderId}#`));

  it('never lets a key attribute or a secret out of a response it should not be in', async () => {
    const placed = await api.placeOrder({ isGroupOrder: true, seatNote: 'Row H' });
    expect(placed.status).toBe(201);
    const { orderId, pinCode, qrPayload, signatureBase64 } = placed.body.order;
    const secrets = [pinCode, qrPayload, signatureBase64];

    // The stored item is why this matters: its index key spells out the PIN.
    const stored = table.get(`ORDER#${orderId}`, 'METADATA');
    expect(stored?.GSI2PK).toBe(`PIN#${pinCode}`);
    expect(stored?.GSI1PK).toBe(`TICKET#${TICKET}`);

    const history = await api.getHistory(`?ticketCode=${TICKET}`);
    expect(history.body.orders.map((o: Json) => o.orderId)).toContain(orderId);
    expect(findLeaks(history.body, secrets)).toEqual([]);

    expect(findLeaks((await api.getPublic(orderId)).body, secrets)).toEqual([]);
    expect(findLeaks((await api.getStatus(orderId)).body, secrets)).toEqual([]);
    expect(findLeaks(placed.body, [])).toEqual([]);

    // The owner and staff may see the PIN, but still no key attributes.
    const owner = await api.getStatus(orderId, { 'X-Order-Pin': pinCode });
    expect(owner.body.data.pinCode).toBe(pinCode);
    expect(findLeaks(owner.body, [])).toEqual([]);

    const staff = await api.listOrders({ 'X-Vendor-Pin': TEST_VENDOR_PIN });
    expect(staff.body.orders.find((o: Json) => o.orderId === orderId).pinCode).toBe(pinCode);
    expect(findLeaks(staff.body, [])).toEqual([]);
  });

  it('lists a ticket\'s orders newest first, though the index is sorted by random order ID', async () => {
    const placedAt: Record<string, string> = {};
    for (const time of ['2026-03-14T02:02:00Z', '2026-03-14T03:02:00Z', '2026-03-14T04:02:00Z', '2026-03-14T05:02:00Z']) {
      vi.setSystemTime(new Date(time));
      placedAt[(await api.placeOrder()).body.order.orderId] = time;
    }

    const history = await api.getHistory(`?ticketCode=${TICKET}`);
    const times = history.body.orders.map((o: Json) => placedAt[o.orderId]);
    expect(times).toEqual([...times].sort().reverse());
    expect(times).toHaveLength(4);
  });

  it('counts wrong PINs in the table with one conditional write each', async () => {
    const { orderId, pinCode } = (await api.placeOrder()).body.order;

    expect((await api.getStatus(orderId, { 'X-Order-Pin': pinCode })).body.access).toBe('owner');
    expect(pinCounter(orderId)?.failures).toBe(0);

    for (let i = 0; i < MAX_FAILURES; i++) {
      await api.getStatus(orderId, { 'X-Order-Pin': WRONG_PIN });
    }
    const counter = pinCounter(orderId);
    expect(counter?.failures).toBe(MAX_FAILURES);
    // The counter removes itself by TTL an hour after its window (02:15) ends.
    expect(counter?.ttl).toBe(Date.parse('2026-03-14T02:15:00Z') / 1000 + 3600);

    // The count is taken by a conditional update that asks for the new total.
    const counts = table.sent('UpdateCommand').filter((input) => String(input.UpdateExpression).startsWith('ADD #failures :one'));
    expect(counts.length).toBeGreaterThanOrEqual(MAX_FAILURES);
    for (const input of counts) {
      expect(input.ConditionExpression).toBe('attribute_not_exists(#failures) OR #failures < :limit');
      expect(input.ReturnValues).toBe('UPDATED_NEW');
    }

    const locked = await api.getStatus(orderId, { 'X-Order-Pin': pinCode });
    expect(locked.body.access).toBe('public');
    expect(locked.body.pinLocked).toBe(true);
    // A locked order is neither compared nor counted again.
    expect(pinCounter(orderId)?.failures).toBe(MAX_FAILURES);
    expect((await api.collect(orderId, { pinCode })).status).toBe(429);

    vi.setSystemTime(new Date('2026-03-14T02:15:00Z'));
    expect((await api.getStatus(orderId, { 'X-Order-Pin': pinCode })).body.access).toBe('owner');
    expect((await api.collect(orderId, { pinCode })).status).toBe(200);
  });

  it('compares at most five PINs however many arrive at once', async () => {
    const { orderId, pinCode } = (await api.placeOrder()).body.order;

    const burst = await Promise.all(
      Array.from({ length: 30 }, (_, i) => api.getStatus(orderId, { 'X-Order-Pin': i === 29 ? pinCode : WRONG_PIN }))
    );
    expect(burst.filter((r) => r.body.access === 'owner')).toHaveLength(0);
    expect(pinCounter(orderId)?.failures).toBe(MAX_FAILURES);
  });

  it('lets the owner pay and collect with the signed pass while the PIN is locked', async () => {
    const order = (await api.placeOrder()).body.order;
    for (let i = 0; i < MAX_FAILURES; i++) {
      await api.getStatus(order.orderId, { 'X-Order-Pin': WRONG_PIN });
    }
    expect((await api.pay({ orderId: order.orderId, amount: order.total, pinCode: order.pinCode })).status).toBe(429);

    expect((await api.pay({ orderId: order.orderId, amount: order.total, pass: order.qrPayload })).status).toBe(200);
    expect((await api.collect(order.orderId, { pass: order.qrPayload })).status).toBe(200);
    expect(table.get(`ORDER#${order.orderId}`, 'METADATA')).toMatchObject({ status: 'COMPLETED', paymentStatus: 'PAID' });
    // The pass was never counted as a PIN attempt.
    expect(pinCounter(order.orderId)?.failures).toBe(MAX_FAILURES);
  });

  it('never takes a counter below zero or creates one by handing an attempt back', async () => {
    const { db } = await import('@/lib/db/client');
    const { orderId, pinCode } = (await api.placeOrder()).body.order;

    // Nothing was counted in this window, so there is nothing to hand back.
    await db.forgiveAttempt(`ORDERPIN#${orderId}#1`);
    expect(table.all().filter((item) => String(item.PK).startsWith('ATTEMPTS#'))).toHaveLength(0);

    // One wrong PIN, then the same attempt handed back twice: zero, not minus one.
    await api.getStatus(orderId, { 'X-Order-Pin': WRONG_PIN });
    const windowKey = String(pinCounter(orderId)?.PK).replace('ATTEMPTS#', '');
    await db.forgiveAttempt(windowKey);
    await db.forgiveAttempt(windowKey);
    expect(pinCounter(orderId)?.failures).toBe(0);
    expect((await api.getStatus(orderId, { 'X-Order-Pin': pinCode })).body.access).toBe('owner');
  });

  it('refuses the PIN, rather than guess, when the table gives no count back', async () => {
    const { orderId, pinCode } = (await api.placeOrder()).body.order;
    vi.spyOn(console, 'error').mockImplementation(() => {});

    // A table that performs the count but does not return the new total.
    const real = table.send.getMockImplementation()!;
    table.send.mockImplementation(async (command) => {
      const result = await real(command);
      return command.constructor.name === 'UpdateCommand' ? {} : result;
    });

    const res = await api.getStatus(orderId, { 'X-Order-Pin': pinCode });
    expect(res.status).toBe(500);
    expect(findLeaks(res.body, [pinCode])).toEqual([]);
    vi.restoreAllMocks();
  });
});
