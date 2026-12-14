import assert from 'assert';
import { readWithRetry } from '../src/db/clickhouseRead';

const timeout = Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' });
const row = (value: number) => ({ json: () => value });

describe('ClickHouse export read retries', () => {
  it('restarts a buffered query without keeping partial rows', async () => {
    const delays: number[] = [];
    let calls = 0;
    const result = await readWithRetry<number>('\nWITH 1 AS x SELECT x', async () => {
      calls++;
      if (calls === 1) throw timeout;
      return (async function* () {
        yield [row(1)];
        if (calls === 2) throw Object.assign(new Error(), { code: 'ECONNRESET' });
        yield [row(2)];
      })();
    }, 3, undefined, async ms => { delays.push(ms); });
    assert.deepStrictEqual(result, [1, 2]);
    assert.deepStrictEqual(delays, [1000, 2000]);
  });

  it('stops after the initial attempt and three retries', async () => {
    const delays: number[] = [];
    let calls = 0;
    await assert.rejects(readWithRetry('SELECT 1', async () => {
      calls++;
      throw timeout;
    }, 3, undefined, async ms => { delays.push(ms); }), timeout);
    assert.strictEqual(calls, 4);
    assert.deepStrictEqual(delays, [1000, 2000, 4000]);
  });

  it('retries a stream only before delivering the first row', async () => {
    const received: number[] = [];
    let calls = 0;
    await assert.rejects(readWithRetry<number>('SELECT 1', async () => {
      if (++calls === 1) throw timeout;
      return (async function* () {
        yield [row(1)];
        throw timeout;
      })();
    }, 3, value => received.push(value), async () => {}), timeout);
    assert.strictEqual(calls, 2);
    assert.deepStrictEqual(received, [1]);
  });

  it('reports server exceptions embedded in either JSON stream format before delivering them', async () => {
    const message = 'Code: 241. DB::Exception: memory limit exceeded (MEMORY_LIMIT_EXCEEDED)';
    for (const exception of [[message], { exception: message }]) {
      const received: unknown[] = [];
      const request = async () => (async function* () {
        yield [{ json: () => [1] }, { json: () => exception }];
      })();
      await assert.rejects(readWithRetry<unknown>('SELECT 1', request, 3, value => received.push(value)),
        { code: '241', message });
      assert.deepStrictEqual(received, [[1]]);
    }
  });

  it('does not retry writes, disabled retries or database errors', async () => {
    const failure = Object.assign(new Error('Syntax error'), { code: '62' });
    for (const [sql, retries, error] of [
      ['INSERT INTO labels VALUES (1)', 3, timeout],
      ['DROP TABLE labels', 3, timeout],
      ['SELECT 1', 0, timeout],
      ['SELECT', 3, failure],
    ] as const) {
      let calls = 0;
      await assert.rejects(readWithRetry(sql, async () => {
        calls++;
        throw error;
      }, retries, undefined, async () => {}), error);
      assert.strictEqual(calls, 1);
    }
  });
});
