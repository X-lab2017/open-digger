import { ClickHouseClient, createClient, Row } from '@clickhouse/client';
import getConfig from '../config';
import { Readable } from 'stream';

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

export async function query<T = any[]>(q: string, options: any = {}): Promise<T[]> {
  const result: T[] = [];
  await queryStream(q, row => result.push(row), options);
  return result;
}

export async function queryStream<T = any>(q: string, onRow: (row: T) => void, options: any = {}): Promise<void> {
  return new Promise(async (resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void) => {
      if (!settled) { settled = true; fn(); }
    };
    try {
      const resultSet = await (await getClient()).query({ query: q, format: 'JSONCompactEachRow', ...options });
      const stream: any = resultSet.stream();
      stream.on('data', (rows: Row[]) => {
        try {
          rows.forEach(row => onRow(row.json()));
        } catch (e) {
          stream.destroy();
          settle(() => reject(e));
        }
      });
      stream.on('end', () => settle(() => resolve()));
      stream.on('error', (err: any) => {
        console.error(`Query stream error: ${err}`);
        settle(() => reject(err));
      });
    } catch (e) {
      console.error(`Caught error ${e} while query: ${q}`);
      settle(() => reject(e));
    }
  });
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
