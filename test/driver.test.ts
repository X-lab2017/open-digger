import assert from 'assert';
import { normalizeLocation, normalizedLocationSql } from '../src/location';
import { query as queryClickhouse, queryStream as queryClickhouseStream } from '../src/db/clickhouse';

describe('Database driver test', () => {
  describe('ClickHouse', () => {
    it('matches profile and geocoding keys for historical locations', async () => {
      const rows = await queryClickhouse<string[]>(`
        SELECT gu.location, ${normalizedLocationSql('gu.location')} AS clean, l.location
        FROM (
          SELECT concat(' ', char(number), ' 東京') AS location
          FROM numbers(128) WHERE number < 32 OR number = 127
        ) gu
        INNER JOIN (SELECT '東京' AS location) l
          ON ${normalizedLocationSql('gu.location')} = l.location`);
      assert.strictEqual(rows.length, 33);
      for (const [raw, clean, matched] of rows) {
        assert.strictEqual(clean, normalizeLocation(raw));
        assert.strictEqual(matched, '東京');
      }
    });
    it('Should return correct database name', async () => {
      const result = await queryClickhouse<any>('SHOW DATABASES');
      assert.strictEqual(result.some(a => a.includes('opensource')), true);
    });
    it('Should return correct table name', async () => {
      const result = await queryClickhouse<any>('SHOW TABLES');
      assert.strictEqual(result.some(a => a.includes('events')), true);
    });
    it('Should return correct event count with original format', async () => {
      const result = await queryClickhouse<any>('SELECT COUNT() FROM events');
      assert.strictEqual(parseInt(result[0][0]) > 1e3, true);
    });
    it('Should return correct event count with specified format', async () => {
      const result = await queryClickhouse<any>('SELECT COUNT() AS count FROM events', { format: 'JSONEachRow' });
      assert.strictEqual(parseInt(result[0].count) > 1e3, true);
    });
    it('Should return correct event count with stream query', async () => {
      const result: any[] = [];
      await queryClickhouseStream('SELECT COUNT() AS count, toYear(created_at) AS year FROM events WHERE year <= 2016 GROUP BY year', row => result.push(row), { format: 'JSONEachRow' });
      assert.strictEqual(result.every(r => parseInt(r.count) > 1e3), true);
    });
  });
});
