import assert from 'assert';
import { createSource, ActivityRow, Account } from '../src/scripts/openGalaxy/queries';

const db = require('../src/db/clickhouse');
const months = ['2025-12', ...Array.from({ length: 11 }, (_, i) => '2026-' + String(i + 1).padStart(2, '0'))];
const monthKeys = months.map(m => Number(m.replace('-', '')));
const project = ':projects/example';
const id = '18446744073709551615';

describe('OpenGalaxy read-only ClickHouse source', () => {
  const originalQuery = db.query;
  afterEach(() => { db.query = originalQuery; });

  it('validates the ordered 12-month window before reading', () => {
    db.query = () => assert.fail('unexpected read');
    for (const invalid of [
      months.slice(1), [...months, '2026-12'], [...months].reverse(),
      ['2025-11', ...months.slice(1)], ['2025-13', ...months.slice(1)],
      ["2025-12' OR 1=1", ...months.slice(1)],
    ]) assert.throws(() => createSource(invalid), /12 consecutive/);
  });

  it('uses half-open month bounds and preserves the unrounded project score and UInt64 counts', async () => {
    const input = months.slice();
    const source = createSource(input);
    input[0] = '1990-01';
    db.query = async (sql: string, options: any) => {
      assert.match(sql, /^\s*SELECT/);
      assert.match(sql, /arrayDistinct\(arrayConcat\(r.ids, o.ids\)\)/);
      assert.match(sql, /e.created_at >= \{start:Date\} AND e.created_at < \{end:Date\}/);
      assert.deepStrictEqual(options.query_params, { start: '2025-12-01', end: '2026-12-01' });
      assert.strictEqual(options.format, 'JSONEachRow');
      assert.strictEqual(options.clickhouse_settings.output_format_json_quote_64bit_integers, 1);
      if (sql.includes('global_openrank')) {
        assert.match(sql, /e.type = 'Repo'/);
        assert.match(sql, /sum\(v\) AS score/);
        return monthKeys.map(m => ({ pid: project, m, score: 0.00001 }));
      }
      assert.match(sql, /uniqExact\(pl, actid\) AS participants, uniqExact\(pl, tid\) AS items/);
      return monthKeys.map(m => ({ pid: project, m, participants: id, items: '7' }));
    };
    assert.strictEqual((await source.ranks())[0].score, 0.00001);
    assert.strictEqual((await source.volume())[0].participants, id);
  });

  it('ranks contributors after aggregation by project, platform and account', async () => {
    const row = { pid: project, pl: 'GitHub', uid: id, login: 'example', score: 12, d: monthKeys.map(m => [m, 1]) };
    db.query = async (sql: string) => {
      assert.match(sql, /FROM normalized_community_openrank AS e/);
      assert.match(sql, /NOT endsWith\(e.actor_login, '\[bot\]'\)/);
      assert.match(sql, /id = ':bot'/);
      assert.match(sql, /GROUP BY pid, pl, uid HAVING score > 0\s+ORDER BY pid, score DESC, pl, uid LIMIT 20 BY pid/);
      return [row];
    };
    assert.deepStrictEqual(await createSource(months).contrib(), [row]);
  });

  it('lazily reads six disjoint activity batches, retaining the set of labels per source', async () => {
    let offset = 0;
    db.query = async (sql: string, options: any) => {
      assert.match(sql, /groupArrayIf\(\(uid, round\(v, 6\)\), uid > 0 AND NOT bot/);
      assert.match(sql, /WHERE notEmpty\(project_ids\)/);
      assert.match(sql, /issue_author_id, actor_id\) AS actor_id/);
      assert.deepStrictEqual(options.query_params, {
        start: months[offset] + '-01',
        end: (months[offset + 2] || '2026-12') + '-01',
      });
      const keys = monthKeys.slice(offset, offset + 2);
      offset += 2;
      return keys.map(m => ({
        project_ids: [project, ':projects/second'], m, pl: 'GitHub', activity: 2, actors: [[id, 1]],
      }));
    };
    const batches = createSource(months).activity();
    assert.strictEqual(offset, 0);
    const seen: ActivityRow[] = [];
    for await (const rows of batches) {
      assert.strictEqual(offset, seen.length + 2);
      seen.push(...rows);
    }
    assert.deepStrictEqual(seen.map(r => r.m), monthKeys);
    assert.strictEqual(seen[0].actors[0][0], id);
  });

  it('rejects gaps across projects but allows missing metrics for individual accounts', async () => {
    const source = createSource(months);
    db.query = async () => monthKeys.slice(1).map(m => ({ pid: project, m, score: 1 }));
    await assert.rejects(source.ranks(), /incomplete/);
    db.query = async () => [];
    await assert.rejects(source.volume(), /incomplete/);
    await assert.rejects(source.contrib(), /incomplete/);
    await assert.rejects(async () => { for await (const _ of source.activity()) assert.fail(); }, /incomplete/);
    assert.deepStrictEqual(await source.users([{ pl: 'GitHub', uid: id }]), []);
  });

  it('batches exact account keys, deduplicates requests and binds platform names', async () => {
    const source = createSource(months);
    const accounts: Account[] = Array.from({ length: 8500 }, (_, i) => ({ pl: 'GitHub', uid: String(i + 1) }));
    const platform = "Gitee' OR 1=1";
    const first = { pl: 'GitHub', uid: id };
    const second = { pl: platform, uid: id };
    let calls = 0;
    db.query = async (sql: string, options: any) => {
      calls++;
      assert.match(sql, /^WITH requested AS/);
      assert.match(sql, /\(e.platform, e.actor_id\) IN \(SELECT \* FROM requested\)/);
      assert.ok(!sql.includes(platform));
      if (calls === 1) {
        assert.strictEqual(options.query_params.pl1, platform);
        assert.ok(sql.includes(id));
        return [first, second].map(key => ({ ...key, login: 'example', d: [[202601, 1]] }));
      }
      assert.ok(!sql.includes(id));
      return [];
    };
    assert.deepStrictEqual(await source.users([]), []);
    assert.deepStrictEqual(await source.useract([]), []);
    assert.strictEqual(calls, 0);
    const rows = await source.users([first, second, ...accounts, first]);
    assert.strictEqual(calls, 2);
    assert.deepStrictEqual(rows.map(({ pl, uid }) => ({ pl, uid })), [first, second]);
  });

  it('includes the PR author in activity and rejects wrong-platform or repeated responses', async () => {
    const source = createSource(months);
    const key = { pl: 'Gitee', uid: '12' };
    const row = { ...key, vals: [[202601, 4.2]] };
    db.query = async (sql: string) => {
      assert.match(sql, /e.issue_author_id\) IN \(SELECT \* FROM requested\)/);
      assert.match(sql, /WHERE \(pl, actor_id\) IN \(SELECT \* FROM requested\)/);
      return [row];
    };
    assert.deepStrictEqual(await source.useract([key]), [row]);
    db.query = async () => [{ ...row, pl: 'GitHub' }];
    await assert.rejects(source.useract([key]), /unexpected account/);
    db.query = async () => [row, row];
    await assert.rejects(source.useract([key]), /unexpected account/);
  });

  it('never interpolates invalid UInt64s and propagates database failures', async () => {
    const source = createSource(months);
    db.query = () => assert.fail('unexpected read');
    for (const uid of ['-1', '0', '01', '1e9', '18446744073709551616', '1]) FROM events']) {
      await assert.rejects(source.users([{ pl: 'GitHub', uid }]), /invalid account/);
    }
    const failure = new Error('read failed');
    db.query = async () => { throw failure; };
    await assert.rejects(source.contrib(), failure);
    await assert.rejects(source.useract([{ pl: 'GitHub', uid: id }]), failure);
  });
});
