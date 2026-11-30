import { vi } from 'vitest';
import { CATALOG_ITEMS } from '@/data/catalog';

/**
 * A small stand-in for the DynamoDB table, for tests of the DynamoDB code
 * path that need what was written to come back when it is read.
 *
 * It keeps whole items, key and index attributes included, and returns them
 * the way DynamoDB does (both indexes project ALL attributes). It understands
 * only the commands and expressions this app sends; anything else throws, so
 * a change to the data layer shows up here as a failing test.
 */

type Item = Record<string, unknown>;
type Command = { constructor: { name: string }; input: Record<string, unknown> };

function conditionalCheckFailed(): Error {
  return Object.assign(new Error('The conditional request failed'), {
    name: 'ConditionalCheckFailedException',
  });
}

export function createFakeTable() {
  const items = new Map<string, Item>();
  const keyOf = (key: Item) => `${String(key.PK)}|${String(key.SK)}`;
  const put = (item: Item) => items.set(keyOf(item), structuredClone(item));

  for (const item of CATALOG_ITEMS) {
    put({ PK: `ITEM#${item.id}`, SK: 'METADATA', ...item });
  }

  /** The update shapes the app uses, applied to a copy of the stored item. */
  function applyUpdate(input: Record<string, unknown>): Item {
    const key = input.Key as Item;
    const expression = String(input.UpdateExpression);
    const values = (input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
    const existing = items.get(keyOf(key));
    const next: Item = existing ? structuredClone(existing) : { ...key };

    if (expression === 'ADD #failures :one SET #ttl = if_not_exists(#ttl, :ttl)') {
      next.failures = Number(next.failures ?? 0) + Number(values[':one']);
      next.ttl ??= values[':ttl'];
    } else if (expression === 'ADD #failures :minusOne') {
      if (!existing || Number(existing.failures ?? 0) <= Number(values[':zero'])) {
        throw conditionalCheckFailed();
      }
      next.failures = Number(next.failures) + Number(values[':minusOne']);
    } else if (expression === 'SET stock = stock - :qty') {
      if (!existing || Number(existing.stock) < Number(values[':qty'])) {
        throw conditionalCheckFailed();
      }
      next.stock = Number(existing.stock) - Number(values[':qty']);
    } else if (expression === 'SET #st = :status, updatedAt = :updatedAt') {
      next.status = values[':status'];
      next.updatedAt = values[':updatedAt'];
    } else if (expression === 'SET paymentStatus = :ps, updatedAt = :updatedAt') {
      next.paymentStatus = values[':ps'];
      next.updatedAt = values[':updatedAt'];
    } else if (expression === 'ADD loyaltyPoints :p') {
      next.loyaltyPoints = Number(next.loyaltyPoints ?? 0) + Number(values[':p']);
    } else if (expression === 'SET loyaltyTier = :t') {
      next.loyaltyTier = values[':t'];
    } else {
      throw new Error(`fakeDynamo: unsupported UpdateExpression: ${expression}`);
    }
    return next;
  }

  function putWithCondition(input: Record<string, unknown>) {
    const item = input.Item as Item;
    const condition = input.ConditionExpression as string | undefined;
    if (condition === 'attribute_not_exists(PK)') {
      if (items.has(keyOf(item))) throw conditionalCheckFailed();
    } else if (condition !== undefined) {
      throw new Error(`fakeDynamo: unsupported ConditionExpression: ${condition}`);
    }
    return item;
  }

  const send = vi.fn(async (command: Command) => {
    const { input } = command;
    const values = (input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;

    switch (command.constructor.name) {
      case 'GetCommand': {
        const found = items.get(keyOf(input.Key as Item));
        return found ? { Item: structuredClone(found) } : {};
      }
      case 'PutCommand': {
        put(putWithCondition(input));
        return {};
      }
      case 'UpdateCommand': {
        const next = applyUpdate(input);
        put(next);
        return { Attributes: structuredClone(next) };
      }
      case 'DeleteCommand': {
        const key = keyOf(input.Key as Item);
        const existing = items.get(key);
        if (input.ConditionExpression === 'orderId = :id' && existing?.orderId !== values[':id']) {
          throw conditionalCheckFailed();
        }
        items.delete(key);
        return {};
      }
      case 'QueryCommand': {
        const index = String(input.IndexName);
        const attribute = `${index}PK`;
        const wanted = Object.values(values)[0];
        const found = Array.from(items.values()).filter((item) => item[attribute] === wanted);
        return { Items: structuredClone(found) };
      }
      case 'ScanCommand': {
        const prefix = String(values[':prefix']);
        const found = Array.from(items.values()).filter(
          (item) => String(item.PK).startsWith(prefix) && (values[':sk'] === undefined || item.SK === values[':sk'])
        );
        return { Items: structuredClone(found) };
      }
      case 'TransactWriteCommand': {
        const operations = input.TransactItems as Array<{ Put?: Record<string, unknown>; Update?: Record<string, unknown> }>;
        // All or nothing: work out every write first, then store them.
        const staged: Item[] = [];
        const reasons = operations.map((operation) => {
          try {
            if (operation.Put) staged.push(putWithCondition(operation.Put));
            else if (operation.Update) staged.push(applyUpdate(operation.Update));
            return { Code: 'None' };
          } catch (err) {
            if (!(err instanceof Error && err.name === 'ConditionalCheckFailedException')) throw err;
            return { Code: 'ConditionalCheckFailed' };
          }
        });
        if (reasons.some((reason) => reason.Code !== 'None')) {
          throw Object.assign(new Error('Transaction cancelled'), {
            name: 'TransactionCanceledException',
            CancellationReasons: reasons,
          });
        }
        staged.forEach(put);
        return {};
      }
      default:
        throw new Error(`fakeDynamo: unsupported command ${command.constructor.name}`);
    }
  });

  return {
    send,
    /** Every stored item, as DynamoDB holds it. */
    all: () => Array.from(items.values()).map((item) => structuredClone(item)),
    get: (PK: string, SK: string) => items.get(`${PK}|${SK}`),
  };
}

export type FakeTable = ReturnType<typeof createFakeTable>;

/**
 * Reloads the app's modules so they talk to `table` instead of AWS. Call
 * `vi.doUnmock('@aws-sdk/lib-dynamodb')` and `vi.unstubAllEnvs()` afterwards.
 */
export function useFakeTable(table: FakeTable) {
  vi.resetModules();
  vi.stubEnv('USE_LOCAL_STORAGE', 'false');
  vi.doMock('@aws-sdk/lib-dynamodb', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@aws-sdk/lib-dynamodb')>();
    return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: table.send }) } };
  });
}
