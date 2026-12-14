import assert from 'assert';
import { loadIssueCandidates } from '../src/cron/issueCandidates';
import { DeadlineReachedError } from '../src/cron/decisionQuota';

const db = require('../src/db/clickhouse');
const config = {
  candidateBatchSize: 50000, maxIssueFailures: 5, maxBodyChars: 10000,
  maxDescriptionChars: 1000, maxReadmeChars: 4000, maxTopics: 30,
};
const issue = (platform: string, id: number, repoId: string) =>
  [platform, String(id), repoId, 'org/repo', id, 'title', 'body', ['bug']];

describe('Issue candidate repository lookups', () => {
  const originalQuery = db.query;
  afterEach(() => { db.query = originalQuery; });

  it('looks up each platform and repository once and preserves issues without context', async () => {
    const calls: any[] = [];
    db.query = async (sql: string, options: any) => {
      if (!options.query_params) {
        assert.match(sql, /issues_with_label/);
        assert.doesNotMatch(sql, /repo_info/);
        return [issue('GitHub', 1, '7'), issue('GitHub', 2, '7'), issue('Gitee', 3, '7'), issue('GitHub', 4, '8')];
      }
      assert.match(sql, /PREWHERE platform/);
      assert.match(sql, /HAVING argMax\(status, updated_at\) = 'normal'/);
      calls.push(options.query_params);
      return [['7', options.query_params.platform, 'readme', ['topic']]];
    };
    const rows = await loadIssueCandidates('label', config, true, Date.now() + 60000);
    assert.deepStrictEqual(calls, [
      { platform: 'GitHub', repoIds: ['7', '8'] }, { platform: 'Gitee', repoIds: ['7'] },
    ]);
    assert.deepStrictEqual(rows.map(r => [r.id, r.repoDescription]), [[1, 'GitHub'], [2, 'GitHub'], [3, 'Gitee'], [4, '']]);
    assert.deepStrictEqual(rows[0].repoTopics, ['topic']);
    assert.strictEqual(rows[3].repoReadme, '');
    assert.deepStrictEqual(rows[3].repoTopics, []);
  });

  it('skips lookups for empty batches and missing repo_info', async () => {
    let calls = 0;
    db.query = async (sql: string) => {
      assert.match(sql, /FROM export_repo/);
      return ++calls === 1 ? [] : [issue('GitHub', 1, '7')];
    };
    const load = (hasInfo: boolean) => loadIssueCandidates('export_repo', config, hasInfo, Date.now() + 60000);
    assert.deepStrictEqual(await load(true), []);
    const [row] = await load(false);
    assert.strictEqual(row.sourceScope, 'export_repo');
    assert.strictEqual(row.repoDescription, '');
    assert.strictEqual(calls, 2);
  });

  it('bounds lookup batches and keeps UInt64 keys intact in query parameters', async () => {
    const ids = Array.from({ length: 501 }, (_, i) => '900719925474099' + i.toString().padStart(3, '0'));
    const batches: string[][] = [];
    db.query = async (_sql: string, options: any) => {
      if (!options.query_params) return ids.map((id, i) => issue('GitHub', i, id));
      batches.push(options.query_params.repoIds);
      return [];
    };
    await loadIssueCandidates('label', config, true, Date.now() + 60000);
    assert.deepStrictEqual(batches.map(b => b.length), [500, 1]);
    assert.deepStrictEqual(batches.flat(), ids);
  });

  it('checks the deadline before starting another query', async () => {
    db.query = async () => assert.fail('Unexpected query after deadline');
    await assert.rejects(loadIssueCandidates('label', config, true, Date.now()), DeadlineReachedError);
  });
});
