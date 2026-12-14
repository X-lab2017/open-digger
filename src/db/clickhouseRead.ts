import { ClickHouseError } from '@clickhouse/client';

const transientErrors = new Set(['ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'EAI_AGAIN', 'ERR_STREAM_PREMATURE_CLOSE']);

// After HTTP headers have been sent, ClickHouse can encode a server exception
// as the last JSONCompactEachRow or JSONEachRow record of a successful response.
function checkServerException(value: unknown) {
  const message = Array.isArray(value)
    ? value.length === 1 && value[0]
    : value && typeof value === 'object' && 'exception' in value && Object.keys(value).length === 1 && value.exception;
  if (typeof message !== 'string') return;
  const match = /^Code: (\d+)\. DB::Exception: /.exec(message);
  if (match) throw new ClickHouseError({ code: match[1], message });
}

export async function readWithRetry<T>(
  sql: string,
  request: () => Promise<AsyncIterable<Array<{ json(): T }>>>,
  retries: number,
  onRow?: (row: T) => void,
  wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
): Promise<T[]> {
  const canRetry = Number.isSafeInteger(retries) && retries > 0 && /^\s*(SELECT|WITH)\b/i.test(sql);
  for (let attempt = 0; ; attempt++) {
    // Buffered results belong to one attempt. Stream callbacks cannot be replayed.
    const result: T[] = [];
    let delivered = false;
    try {
      for await (const rows of await request()) {
        for (const row of rows) {
          const value = row.json();
          checkServerException(value);
          if (onRow) {
            delivered = true;
            onRow(value);
          } else {
            result.push(value);
          }
        }
      }
      return result;
    } catch (error: any) {
      if (!canRetry || delivered || attempt >= retries || !transientErrors.has(error.code)) throw error;
      const delay = Math.min(1000 * 2 ** attempt, 30000);
      console.warn(`ClickHouse read failed (${error.code}), retry ${attempt + 1}/${retries} in ${delay}ms`);
      await wait(delay);
    }
  }
}
