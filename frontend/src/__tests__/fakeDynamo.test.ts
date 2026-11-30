import { describe, expect, it } from 'vitest';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { createFakeTable } from './fakeDynamo';

/**
 * The stand-in table is only useful if it refuses what DynamoDB refuses.
 * These tests pin the rules the rest of the suite leans on.
 */

const TableName = 'test';
// The fake reads only the command's name and input.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (table: ReturnType<typeof createFakeTable>, command: any) => table.send(command) as Promise<any>;

describe('the stand-in DynamoDB table', () => {
  it('refuses names and values that are defined but not used, or used but not defined', async () => {
    const table = createFakeTable();
    const Key = { PK: 'A', SK: 'B' };

    await expect(
      run(table, new UpdateCommand({ TableName, Key, UpdateExpression: 'ADD n :one', ExpressionAttributeValues: { ':one': 1, ':spare': 2 } }))
    ).rejects.toMatchObject({ name: 'ValidationException' });
    await expect(
      run(
        table,
        new UpdateCommand({
          TableName,
          Key,
          UpdateExpression: 'ADD n :one',
          ExpressionAttributeNames: { '#spare': 'spare' },
          ExpressionAttributeValues: { ':one': 1 },
        })
      )
    ).rejects.toMatchObject({ name: 'ValidationException' });
    await expect(run(table, new UpdateCommand({ TableName, Key, UpdateExpression: 'ADD #n :one', ExpressionAttributeValues: { ':one': 1 } }))).rejects.toMatchObject({
      name: 'ValidationException',
    });
    await expect(run(table, new UpdateCommand({ TableName, Key, UpdateExpression: 'ADD n :one' }))).rejects.toMatchObject({ name: 'ValidationException' });
  });

  it('refuses a reserved word used as a bare attribute name', async () => {
    const table = createFakeTable();
    const Key = { PK: 'A', SK: 'B' };
    await expect(
      run(table, new UpdateCommand({ TableName, Key, UpdateExpression: 'SET ttl = :t', ExpressionAttributeValues: { ':t': 1 } }))
    ).rejects.toMatchObject({ name: 'ValidationException' });
    await expect(
      run(
        table,
        new UpdateCommand({ TableName, Key, UpdateExpression: 'SET #ttl = :t', ExpressionAttributeNames: { '#ttl': 'ttl' }, ExpressionAttributeValues: { ':t': 1 } })
      )
    ).resolves.toEqual({});
  });

  it('returns attributes from an update only when asked, and only the updated ones for UPDATED_NEW', async () => {
    const table = createFakeTable();
    const Key = { PK: 'A', SK: 'B' };
    const update = { TableName, Key, UpdateExpression: 'ADD n :one', ExpressionAttributeValues: { ':one': 1 } };

    expect(await run(table, new UpdateCommand(update))).toEqual({});
    expect(await run(table, new UpdateCommand({ ...update, ReturnValues: 'UPDATED_NEW' }))).toEqual({ Attributes: { n: 2 } });
    expect(await run(table, new UpdateCommand({ ...update, ReturnValues: 'ALL_NEW' }))).toEqual({ Attributes: { PK: 'A', SK: 'B', n: 3 } });
  });

  it('applies a condition only when the command carries one', async () => {
    const table = createFakeTable();
    const Key = { PK: 'A', SK: 'B' };
    const down = { TableName, Key, UpdateExpression: 'ADD n :minus', ExpressionAttributeValues: { ':minus': -1 } };

    // No condition: nothing stops the counter going below zero.
    await run(table, new UpdateCommand(down));
    expect(table.get('A', 'B')?.n).toBe(-1);

    await expect(
      run(table, new UpdateCommand({ ...down, ConditionExpression: 'n > :zero', ExpressionAttributeValues: { ':minus': -1, ':zero': 0 } }))
    ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
    expect(table.get('A', 'B')?.n).toBe(-1);

    await expect(
      run(table, new DeleteCommand({ TableName, Key, ConditionExpression: 'n = :other', ExpressionAttributeValues: { ':other': 5 } }))
    ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
    await run(table, new DeleteCommand({ TableName, Key }));
    expect(table.get('A', 'B')).toBeUndefined();
  });

  it('reports a failed condition, not a validation error, when the condition rules the item out', async () => {
    const table = createFakeTable();
    await expect(
      run(
        table,
        new UpdateCommand({
          TableName,
          Key: { PK: 'ITEM#missing', SK: 'METADATA' },
          UpdateExpression: 'SET stock = stock - :qty',
          ConditionExpression: 'attribute_exists(PK) AND stock >= :qty',
          ExpressionAttributeValues: { ':qty': 1 },
        })
      )
    ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
  });

  it('queries an index by its own keys, sorted by its sort key', async () => {
    const table = createFakeTable();
    for (const [id, sort] of [['1', 'b'], ['2', 'c'], ['3', 'a']]) {
      await run(table, new PutCommand({ TableName, Item: { PK: `X#${id}`, SK: 'M', GSI1PK: 'T#1', GSI1SK: sort } }));
    }
    await run(table, new PutCommand({ TableName, Item: { PK: 'X#4', SK: 'M', GSI1PK: 'T#2', GSI1SK: 'a' } }));
    // Not in the index: it has no index sort key.
    await run(table, new PutCommand({ TableName, Item: { PK: 'X#5', SK: 'M', GSI1PK: 'T#1' } }));

    const query = { TableName, IndexName: 'GSI1', KeyConditionExpression: 'GSI1PK = :pk', ExpressionAttributeValues: { ':pk': 'T#1' } };
    const ascending = await run(table, new QueryCommand(query));
    expect(ascending.Items.map((item: { GSI1SK: string }) => item.GSI1SK)).toEqual(['a', 'b', 'c']);
    const descending = await run(table, new QueryCommand({ ...query, ScanIndexForward: false }));
    expect(descending.Items.map((item: { GSI1SK: string }) => item.GSI1SK)).toEqual(['c', 'b', 'a']);
  });

  it('filters a scan and returns whole items, keys included', async () => {
    const table = createFakeTable();
    const result = await run(
      table,
      new ScanCommand({
        TableName,
        FilterExpression: 'begins_with(PK, :prefix) AND SK = :sk',
        ExpressionAttributeValues: { ':prefix': 'ITEM#', ':sk': 'METADATA' },
      })
    );
    expect(result.Items.length).toBeGreaterThan(0);
    expect(result.Items.every((item: { PK: string; SK: string }) => item.PK.startsWith('ITEM#') && item.SK === 'METADATA')).toBe(true);
  });

  it('runs a transaction all or nothing, lists the reason per operation, and refuses two writes to one item', async () => {
    const table = createFakeTable();
    await run(table, new PutCommand({ TableName, Item: { PK: 'TAKEN', SK: 'M' } }));

    const first = { Put: { TableName, Item: { PK: 'NEW', SK: 'M' }, ConditionExpression: 'attribute_not_exists(PK)' } };
    const second = { Put: { TableName, Item: { PK: 'TAKEN', SK: 'M' }, ConditionExpression: 'attribute_not_exists(PK)' } };
    await expect(run(table, new TransactWriteCommand({ TransactItems: [first, second] }))).rejects.toMatchObject({
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
    });
    expect(table.get('NEW', 'M')).toBeUndefined();

    await expect(run(table, new TransactWriteCommand({ TransactItems: [first, first] }))).rejects.toMatchObject({ name: 'ValidationException' });

    await run(table, new TransactWriteCommand({ TransactItems: [first] }));
    expect((await run(table, new GetCommand({ TableName, Key: { PK: 'NEW', SK: 'M' } }))).Item).toEqual({ PK: 'NEW', SK: 'M' });
  });
});
