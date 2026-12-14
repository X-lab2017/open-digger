import { ClickHouseClient, createClient } from '@clickhouse/client';
import getConfig from '../config';
import { Readable } from 'stream';
import { readWithRetry } from './clickhouseRead';

let _client: ClickHouseClient;

async function getClient() {
  // Concurrent tasks may all await the initial config load. Only one client
  // should own the keep-alive timers for a shared HTTP agent.
  if (!_client) {
    const config = await getConfig();
    _client ??= createClient(config.db.clickhouse);
  }
  return _client;
}

export async function getNewClient() {
  return createClient((await getConfig()).db.clickhouse);
}

function executeQuery<T>(q: string, options: any, onRow?: (row: T) => void) {
  const params = { query: q, format: 'JSONCompactEachRow', ...options };
  return readWithRetry<T>(params.query, async () => {
    const result = await (await getClient()).query(params);
    return result.stream<T>();
  }, Number(process.env.CLICKHOUSE_READ_RETRIES ?? 0), onRow);
}

export async function query<T = any[]>(q: string, options: any = {}): Promise<T[]> {
  return executeQuery<T>(q, options);
}

export async function queryStream<T = any>(q: string, onRow: (row: T) => void, options: any = {}): Promise<void> {
  await executeQuery(q, options, onRow);
}

export async function insertRecords(records: any[], table: string) {
  if (records.length === 0) return;
  const stream = new Readable({
    objectMode: true,
    read: () => {
      //
    },
  });
  for (const e of records) if (e) stream.push(e);
  stream.push(null);
  const client = await getClient();
  await client.insert({
    table,
    values: stream,
    format: 'JSONEachRow',
  });
}
