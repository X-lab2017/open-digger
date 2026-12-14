const transientErrors = new Set(['ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'EAI_AGAIN', 'ERR_STREAM_PREMATURE_CLOSE']);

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
          if (onRow) {
            delivered = true;
            onRow(row.json());
          } else {
            result.push(row.json());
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
