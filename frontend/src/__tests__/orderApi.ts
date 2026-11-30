/**
 * Helpers for tests that drive the order routes in-process. The routes are
 * always passed in, never imported here: a test of the DynamoDB code path
 * must load them only after the stand-in table is installed.
 */

export const BASE = 'http://localhost:3000';

/** A PIN that can never be the right one: real PINs run from 1000 to 9999. */
export const WRONG_PIN = '0000';

// Response bodies are checked field by field in the tests.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = Record<string, any>;

type Handler = (request: Request) => Promise<Response>;
type OrderHandler = (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;

export interface OrderRoutes {
  create: Handler;
  list: Handler;
  status: OrderHandler;
  patch: OrderHandler;
  publicView: OrderHandler;
  history: Handler;
  pay: Handler;
}

export function post(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) };
}

async function answer(response: Response) {
  return { status: response.status, headers: response.headers, body: (await response.json()) as Json };
}

export function orderApi(routes: OrderRoutes, ticketCode = 'GP-9014-P') {
  const params = (id: string) => ({ params: Promise.resolve({ id }) });
  return {
    placeOrder: async (overrides: Json = {}) =>
      answer(
        await routes.create(
          new Request(
            `${BASE}/api/orders`,
            post({ items: [{ itemId: 'still-water', quantity: 1 }], stationId: 'M1', ticketCode, ...overrides })
          )
        )
      ),
    getStatus: async (id: string, headers: Record<string, string> = {}) =>
      answer(await routes.status(new Request(`${BASE}/api/orders/${id}/status`, { headers }), params(id))),
    /** A fan marking their order collected, proving ownership as given. */
    collect: async (id: string, proof: { pinCode?: string; pass?: string }) =>
      answer(
        await routes.patch(
          new Request(`${BASE}/api/orders/${id}/status`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: 'COMPLETED', ...proof }),
          }),
          params(id)
        )
      ),
    pay: async (body: Json, headers: Record<string, string> = {}) =>
      answer(await routes.pay(new Request(`${BASE}/api/payment/checkout`, post(body, headers)))),
    getPublic: async (id: string) =>
      answer(await routes.publicView(new Request(`${BASE}/api/orders/${id}/public`), params(id))),
    getHistory: async (query: string) => answer(await routes.history(new Request(`${BASE}/api/orders/history${query}`))),
    listOrders: async (headers: Record<string, string> = {}) =>
      answer(await routes.list(new Request(`${BASE}/api/orders`, { headers }))),
  };
}

/**
 * Walks a response body and lists everything that must not be in it: table
 * or index key attributes, and the given secret values wherever they appear.
 */
export function findLeaks(value: unknown, secrets: string[], path = '$'): string[] {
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
