import { vi } from 'vitest';
import { CATALOG_ITEMS } from '@/data/catalog';

/**
 * A small stand-in for the DynamoDB table, for tests of the DynamoDB code
 * path that need what was written to come back when it is read.
 *
 * It keeps whole items, key and index attributes included, and answers the
 * document-client commands this app sends. Expressions are parsed and
 * evaluated rather than matched as text, and the rules that most often catch
 * out real code are enforced the way DynamoDB enforces them:
 *
 * - every #name and :value an expression uses must be defined, and every one
 *   defined must be used;
 * - a reserved word used as a bare attribute name is refused (the list here
 *   is a short extract of DynamoDB's, not all of it);
 * - a condition applies only when the command carries it;
 * - an update returns attributes only when ReturnValues asks for them;
 * - a query on an index returns only items that have that index's keys,
 *   sorted by its sort key;
 * - a transaction is all or nothing and may not touch one item twice.
 *
 * What it does not reproduce: eventual consistency (every read is
 * consistent), the 1 MB page limit, capacity, throttling, transaction
 * conflicts and TTL deletion. Parentheses for grouping are not supported.
 * It is not a substitute for a run against DynamoDB itself.
 */

type Item = Record<string, unknown>;
type Command = { constructor: { name: string }; input: Record<string, unknown> };

/** Catalogue stock as it was when this module loaded, before any test ran. */
const SEED_ITEMS: Item[] = structuredClone(CATALOG_ITEMS) as unknown as Item[];

const RESERVED_WORDS = new Set(
  (
    'ADD ALL AND ATTRIBUTE BETWEEN BY COMMENT CONDITION COUNT DATA DATE DAY DELETE GROUP HOUR IN INDEX ITEMS KEY ' +
    'KEYS LEVEL LIMIT LOCK NAME NAMES NOT NULL NUMBER OR ORDER OWNER PATH PLAN POSITION REMOVE RESULT ROLE SCAN ' +
    'SET SIZE STATE STATUS TABLE TIME TIMESTAMP TOKEN TOTAL TTL TYPE UNITS USER VALUE VALUES VIEW YEAR ZONE'
  ).split(' ')
);

function awsError(name: string, message: string): Error {
  return Object.assign(new Error(message), { name });
}

const conditionalCheckFailed = () => awsError('ConditionalCheckFailedException', 'The conditional request failed');
const validation = (message: string) => awsError('ValidationException', message);

/** Resolves #names and :values for one command and checks none goes unused. */
class Scope {
  private readonly usedNames = new Set<string>();
  private readonly usedValues = new Set<string>();
  private readonly names: Record<string, string>;
  private readonly values: Record<string, unknown>;

  constructor(input: Record<string, unknown>) {
    this.names = (input.ExpressionAttributeNames ?? {}) as Record<string, string>;
    this.values = (input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
  }

  /** The attribute a path token (`#name` or a bare name) refers to. */
  attribute(token: string): string {
    if (token.startsWith('#')) {
      if (!(token in this.names)) throw validation(`An expression attribute name used in the document path is not defined: ${token}`);
      this.usedNames.add(token);
      return this.names[token];
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(token)) throw validation(`Syntax error; token: "${token}"`);
    if (RESERVED_WORDS.has(token.toUpperCase())) throw validation(`Attribute name is a reserved keyword; reserved keyword: ${token}`);
    return token;
  }

  value(token: string): unknown {
    if (!(token in this.values)) throw validation(`An expression attribute value used in expression is not defined: ${token}`);
    this.usedValues.add(token);
    return this.values[token];
  }

  /** A :value, or the current value of an attribute of `item`. */
  operand(token: string, item: Item | undefined): unknown {
    return token.startsWith(':') ? this.value(token) : item?.[this.attribute(token)];
  }

  assertAllUsed(): void {
    const unusedNames = Object.keys(this.names).filter((name) => !this.usedNames.has(name));
    if (unusedNames.length > 0) throw validation(`Value provided in ExpressionAttributeNames unused in expressions: keys: {${unusedNames.join(', ')}}`);
    const unusedValues = Object.keys(this.values).filter((value) => !this.usedValues.has(value));
    if (unusedValues.length > 0) throw validation(`Value provided in ExpressionAttributeValues unused in expressions: keys: {${unusedValues.join(', ')}}`);
  }
}

function compare(left: unknown, operator: string, right: unknown): boolean {
  if (left === undefined || right === undefined || typeof left !== typeof right) {
    return operator === '<>';
  }
  const [a, b] = [left as number | string, right as number | string];
  switch (operator) {
    case '=':
      return a === b;
    case '<>':
      return a !== b;
    case '<':
      return a < b;
    case '<=':
      return a <= b;
    case '>':
      return a > b;
    case '>=':
      return a >= b;
    default:
      throw validation(`Unsupported operator: ${operator}`);
  }
}

/**
 * Evaluates a condition, key condition or filter. Terms are joined by AND
 * and OR (AND binds tighter); every term is evaluated, so every name and
 * value counts as used.
 */
function matches(expression: string, item: Item | undefined, scope: Scope): boolean {
  if (/[()]/.test(expression.replace(/\b(attribute_not_exists|attribute_exists|begins_with)\s*\([^()]*\)/g, ''))) {
    throw new Error(`fakeDynamo: parentheses are not supported in: ${expression}`);
  }
  const term = (text: string): boolean => {
    const source = text.trim();
    let match = /^attribute_(not_)?exists\s*\(\s*([^\s()]+)\s*\)$/.exec(source);
    if (match) {
      const exists = item !== undefined && item[scope.attribute(match[2])] !== undefined;
      return match[1] ? !exists : exists;
    }
    match = /^begins_with\s*\(\s*([^\s(),]+)\s*,\s*([^\s()]+)\s*\)$/.exec(source);
    if (match) {
      const actual = item?.[scope.attribute(match[1])];
      const prefix = scope.value(match[2]);
      return typeof actual === 'string' && typeof prefix === 'string' && actual.startsWith(prefix);
    }
    match = /^([^\s<>=]+)\s*(<>|<=|>=|=|<|>)\s*([^\s<>=]+)$/.exec(source);
    if (match) {
      return compare(scope.operand(match[1], item), match[2], scope.operand(match[3], item));
    }
    throw new Error(`fakeDynamo: unsupported condition: ${source}`);
  };
  return expression
    .split(/\s+OR\s+/)
    .map((group) => group.split(/\s+AND\s+/).map(term).every(Boolean))
    .some(Boolean);
}

/** Applies an UpdateExpression (SET, ADD and REMOVE clauses) to a copy of the item. */
function applyUpdate(expression: string, existing: Item | undefined, key: Item, scope: Scope): { next: Item; touched: string[] } {
  const next: Item = existing ? structuredClone(existing) : { ...key };
  const touched: string[] = [];
  const clauses = expression.trim().split(/\s*\b(SET|ADD|REMOVE)\b\s*/).filter(Boolean);
  if (clauses.length === 0 || clauses.length % 2 !== 0) throw validation(`Invalid UpdateExpression: ${expression}`);
  const seen = new Set<string>();

  const operand = (token: string): unknown => {
    const fallback = /^if_not_exists\s*\(\s*([^\s(),]+)\s*,\s*([^\s()]+)\s*\)$/.exec(token);
    if (fallback) {
      const current = existing?.[scope.attribute(fallback[1])];
      const otherwise = scope.value(fallback[2]);
      return current === undefined ? otherwise : current;
    }
    return scope.operand(token, existing);
  };

  for (let i = 0; i < clauses.length; i += 2) {
    const keyword = clauses[i];
    if (seen.has(keyword)) throw validation(`The "${keyword}" section can only be used once in an update expression`);
    seen.add(keyword);
    // Commas separate actions; none of this app's operands contain one except
    // if_not_exists(path, :value), which is kept whole.
    const actions = clauses[i + 1].split(/,(?![^()]*\))/).map((action) => action.trim());

    for (const action of actions) {
      if (keyword === 'SET') {
        const assignment = /^([^\s=]+)\s*=\s*(.+)$/.exec(action);
        if (!assignment) throw validation(`Invalid SET action: ${action}`);
        const target = scope.attribute(assignment[1]);
        const sum = /^(.+?)\s+([+-])\s+(.+)$/.exec(assignment[2]);
        if (sum) {
          const [left, right] = [operand(sum[1].trim()), operand(sum[3].trim())];
          if (typeof left !== 'number' || typeof right !== 'number') {
            throw validation('The provided expression refers to an attribute that does not exist in the item');
          }
          next[target] = sum[2] === '+' ? left + right : left - right;
        } else {
          const value = operand(assignment[2].trim());
          if (value === undefined) throw validation('The provided expression refers to an attribute that does not exist in the item');
          next[target] = structuredClone(value);
        }
        touched.push(target);
      } else if (keyword === 'ADD') {
        const parts = /^(\S+)\s+(\S+)$/.exec(action);
        if (!parts) throw validation(`Invalid ADD action: ${action}`);
        const target = scope.attribute(parts[1]);
        const amount = scope.value(parts[2]);
        const current = existing?.[target];
        if (typeof amount !== 'number' || (current !== undefined && typeof current !== 'number')) {
          throw validation('An operand in the update expression has an incorrect data type');
        }
        next[target] = (current ?? 0) + amount;
        touched.push(target);
      } else {
        const target = scope.attribute(action);
        delete next[target];
        touched.push(target);
      }
    }
  }
  return { next, touched };
}

export function createFakeTable() {
  const items = new Map<string, Item>();
  const keyOf = (key: Item) => `${String(key.PK)}|${String(key.SK)}`;
  const store = (item: Item) => items.set(keyOf(item), structuredClone(item));

  for (const item of SEED_ITEMS) {
    store({ PK: `ITEM#${String(item.id)}`, SK: 'METADATA', ...item });
  }

  type Write = { key: string; item: Item | null; attributes?: Item };

  /** Works out one write without storing it. Throws ConditionalCheckFailedException. */
  function plan(kind: 'Put' | 'Update' | 'Delete' | 'ConditionCheck', input: Record<string, unknown>): Write {
    const scope = new Scope(input);
    const key = (kind === 'Put' ? input.Item : input.Key) as Item;
    if (key?.PK === undefined || key?.SK === undefined) throw validation('The provided key element does not match the schema');
    const id = keyOf(key);
    const existing = items.get(id);

    const condition = input.ConditionExpression as string | undefined;
    const allowed = condition === undefined ? true : matches(condition, existing, scope);

    let write: Write;
    if (kind === 'Put') {
      write = { key: id, item: structuredClone(input.Item as Item) };
    } else if (kind === 'Update') {
      let update: ReturnType<typeof applyUpdate>;
      try {
        update = applyUpdate(String(input.UpdateExpression), existing, key, scope);
      } catch (err) {
        // DynamoDB checks the condition first: an update that cannot be
        // applied to an item the condition already ruled out is a failed
        // condition, not a validation error.
        if (allowed || !(err instanceof Error && err.name === 'ValidationException')) throw err;
        throw conditionalCheckFailed();
      }
      const { next, touched } = update;
      const returnValues = (input.ReturnValues as string | undefined) ?? 'NONE';
      let attributes: Item | undefined;
      if (returnValues === 'ALL_NEW') attributes = structuredClone(next);
      else if (returnValues === 'UPDATED_NEW') attributes = Object.fromEntries(touched.filter((name) => name in next).map((name) => [name, next[name]]));
      else if (returnValues === 'ALL_OLD') attributes = existing ? structuredClone(existing) : undefined;
      else if (returnValues !== 'NONE') throw new Error(`fakeDynamo: unsupported ReturnValues: ${returnValues}`);
      write = { key: id, item: next, attributes };
    } else if (kind === 'Delete') {
      write = { key: id, item: null };
    } else {
      write = { key: id, item: existing ? structuredClone(existing) : null };
    }

    scope.assertAllUsed();
    if (!allowed) throw conditionalCheckFailed();
    return write;
  }

  function commit(write: Write): void {
    if (write.item === null) items.delete(write.key);
    else items.set(write.key, structuredClone(write.item));
  }

  function read(kind: 'Query' | 'Scan', input: Record<string, unknown>): Item[] {
    const scope = new Scope(input);
    const index = input.IndexName as string | undefined;
    const partitionKey = index ? `${index}PK` : 'PK';
    const sortKey = index ? `${index}SK` : 'SK';
    let found = Array.from(items.values());
    // An item is in an index only if it has that index's key attributes.
    if (index) found = found.filter((item) => item[partitionKey] !== undefined && item[sortKey] !== undefined);

    if (kind === 'Query') {
      const keyCondition = String(input.KeyConditionExpression);
      found = found.filter((item) => matches(keyCondition, item, scope));
      found.sort((a, b) => (String(a[sortKey]) < String(b[sortKey]) ? -1 : String(a[sortKey]) > String(b[sortKey]) ? 1 : 0));
      if (input.ScanIndexForward === false) found.reverse();
    }
    const filter = input.FilterExpression as string | undefined;
    if (filter !== undefined) found = found.filter((item) => matches(filter, item, scope));
    // With no items, name and value use was never checked: do it against nothing.
    if (kind === 'Query') matches(String(input.KeyConditionExpression), undefined, scope);
    if (filter !== undefined) matches(filter, undefined, scope);
    scope.assertAllUsed();
    return structuredClone(found);
  }

  const send = vi.fn(async (command: Command) => {
    const { input } = command;
    switch (command.constructor.name) {
      case 'GetCommand': {
        const found = items.get(keyOf(input.Key as Item));
        return found ? { Item: structuredClone(found) } : {};
      }
      case 'PutCommand': {
        commit(plan('Put', input));
        return {};
      }
      case 'UpdateCommand': {
        const write = plan('Update', input);
        commit(write);
        return write.attributes ? { Attributes: write.attributes } : {};
      }
      case 'DeleteCommand': {
        commit(plan('Delete', input));
        return {};
      }
      case 'QueryCommand':
        return { Items: read('Query', input) };
      case 'ScanCommand':
        return { Items: read('Scan', input) };
      case 'TransactWriteCommand': {
        const operations = input.TransactItems as Array<Record<string, Record<string, unknown>>>;
        const targets = operations.map((operation) => {
          const operationInput = Object.values(operation)[0];
          return keyOf((operationInput.Item ?? operationInput.Key) as Item);
        });
        if (new Set(targets).size !== targets.length) {
          throw validation('Transaction request cannot include multiple operations on one item');
        }
        const writes: Write[] = [];
        const reasons = operations.map((operation) => {
          const [kind, operationInput] = Object.entries(operation)[0] as ['Put' | 'Update' | 'Delete' | 'ConditionCheck', Record<string, unknown>];
          try {
            writes.push(plan(kind, operationInput));
            return { Code: 'None' };
          } catch (err) {
            if (!(err instanceof Error && err.name === 'ConditionalCheckFailedException')) throw err;
            return { Code: 'ConditionalCheckFailed' };
          }
        });
        if (reasons.some((reason) => reason.Code !== 'None')) {
          throw Object.assign(awsError('TransactionCanceledException', 'Transaction cancelled, please refer cancellation reasons for specific reasons'), {
            CancellationReasons: reasons,
          });
        }
        writes.forEach(commit);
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
    get: (PK: string, SK: string) => {
      const found = items.get(`${PK}|${SK}`);
      return found ? structuredClone(found) : undefined;
    },
    /** The inputs of every command of one kind sent so far, e.g. 'UpdateCommand'. */
    sent: (commandName: string) =>
      send.mock.calls.map(([command]) => command).filter((command) => command.constructor.name === commandName).map((command) => command.input),
  };
}

export type FakeTable = ReturnType<typeof createFakeTable>;

/**
 * Reloads the app's modules so they talk to `table` instead of AWS. Modules
 * imported before this call keep whatever client they had, so a test file
 * that uses the fake table imports the app's code only after calling this
 * (with `await import(...)`). Call `vi.doUnmock('@aws-sdk/lib-dynamodb')`
 * and `vi.unstubAllEnvs()` afterwards.
 */
export function useFakeTable(table: FakeTable) {
  vi.resetModules();
  vi.stubEnv('USE_LOCAL_STORAGE', 'false');
  vi.doMock('@aws-sdk/lib-dynamodb', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@aws-sdk/lib-dynamodb')>();
    return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: table.send }) } };
  });
}
