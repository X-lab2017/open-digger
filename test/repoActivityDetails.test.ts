import assert from 'assert';
import { getRepoActivity, OPEN_ISSUE_WEIGHT } from '../src/metrics/indices';

const db = require('../src/db/clickhouse');

// These fixtures are CTEs: the tests do not create tables or write to the server.
const schema = `created_at DateTime, platform String, type String, action String,
  repo_id UInt64, repo_name String, org_id UInt64, org_login String,
  actor_id UInt64, actor_login String, issue_id UInt64, issue_comment_id UInt64,
  pull_review_comment_id UInt64, pull_merged UInt8,
  issue_author_id UInt64, issue_author_login String`;
const event = (month: number, actorId = 42, extra: Record<string, any> = {}) => ({
  created_at: `2025-${String(month).padStart(2, '0')}-10 12:00:00`,
  platform: 'GitHub', type: 'IssuesEvent', action: 'opened',
  repo_id: 1, repo_name: 'lab/example', org_id: 7, org_login: 'lab',
  actor_id: actorId, actor_login: `user-${actorId}`, issue_id: month,
  issue_comment_id: 0, pull_review_comment_id: 0, pull_merged: 0,
  issue_author_id: actorId, issue_author_login: `user-${actorId}`,
  ...extra,
});
type FixtureEvent = ReturnType<typeof event>;
const columns = Object.keys(event(1));
const literal = (value: string | number | null) => value === null ? 'NULL' : typeof value === 'number'
  ? String(value) : `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const fixtureSql = (events: FixtureEvent[], nullableActorId = false) => {
  // For an empty fixture, select no rows from a typed values table.
  const rows = (events.length ? events : [event(1)]).map(row =>
    `(${columns.map(column => literal(row[column])).join(', ')})`).join(',\n');
  return `WITH events AS (
    SELECT * FROM values('${nullableActorId ? schema.replace('actor_id UInt64', 'actor_id Nullable(UInt64)') : schema}', ${rows}) ${events.length ? '' : 'WHERE 0'}
  ), labels AS (
    SELECT * FROM values('id String, type String, data String',
      ('lab-project', 'Project', '{"deduplicate_org_repos":true}'),
      ('other-project', 'Project', '{}'))
  ), flatten_labels AS (
    SELECT * FROM values('id String, platform String, name String, entity_id UInt64, entity_type String, type String',
      ('lab-company', 'GitHub', 'Lab', 7, 'Org', 'Company'),
      ('lab-company', 'Gitee', 'Lab', 7, 'Org', 'Company'),
      ('lab-project', 'GitHub', 'Lab project', 1, 'Repo', 'Project'),
      ('lab-project', 'GitHub', 'Lab project', 7, 'Org', 'Project'),
      ('other-project', 'GitHub', 'Other project', 1, 'Repo', 'Project'))
  )`;
};
const config = (groupTimeRange?: 'month' | 'quarter' | 'year', extra: Record<string, any> = {}) => ({
  startYear: 2025, startMonth: 1, endYear: 2025, endMonth: 2,
  idOrNames: [{ platform: 'GitHub' as const, repoIds: [1, 2] }],
  groupTimeRange, limit: 0, limitOption: 'all' as const, precision: 2,
  options: { developerDetail: true }, ...extra,
});
const issueScore = Math.sqrt(OPEN_ISSUE_WEIGHT);
const rounded = (value: number) => Math.round(value * 100) / 100;

describe('Repository activity detail aggregation', () => {
  const originalQuery = db.query;
  let events: FixtureEvent[];
  let nullableActorId: boolean;

  beforeEach(() => {
    events = [event(1), event(2)];
    nullableActorId = false;
    db.query = (sql: string, options: any) => originalQuery(`${fixtureSql(events, nullableActorId)}\n${sql}`, {
      ...options,
      clickhouse_settings: {
        ...options?.clickhouse_settings, max_threads: 2, max_execution_time: 20,
        output_format_json_quote_64bit_integers: 0,
      },
    });
  });
  afterEach(() => { db.query = originalQuery; });

  it('keeps separate monthly buckets and the nine-field tuple format', async () => {
    const [row] = await getRepoActivity(config('month'));
    assert.deepStrictEqual(row.details, [
      [['user-42', rounded(issueScore), 42, 'GitHub', 1, 0, 0, 0, 0]],
      [['user-42', rounded(issueScore), 42, 'GitHub', 1, 0, 0, 0, 0]],
    ]);
  });

  for (const range of ['quarter', 'year', undefined] as const) {
    it(`combines the same actor across months for ${range ?? 'the whole range'}`, async () => {
      const [row] = await getRepoActivity(config(range));
      assert.deepStrictEqual(row.details, [
        [['user-42', rounded(2 * issueScore), 42, 'GitHub', 2, 0, 0, 0, 0]],
      ]);
      assert.deepStrictEqual(row.activity, [rounded(2 * issueScore)]);
      assert.deepStrictEqual(row.participants, [2]);
    });
  }

  it('keeps the same actor separate across different quarters', async () => {
    events = [event(1), event(4)];
    const [row] = await getRepoActivity(config('quarter', { endMonth: 4 }));
    assert.deepStrictEqual(row.details.map(bucket => bucket.length), [1, 1]);
    assert.deepStrictEqual(row.details.map(bucket => bucket[0][4]), [1, 1]);
  });

  it('rounds after summing monthly scores, preserving the overall activity algorithm', async () => {
    events = Array.from({ length: 7 }, (_, index) => event(index + 1));
    const [row] = await getRepoActivity(config('year', { endMonth: 7 }));
    assert.deepStrictEqual(row.activity, [rounded(7 * issueScore)]);
    assert.strictEqual(row.details[0][0][1], row.activity[0]);
  });

  it('keeps a single event and different actor IDs distinct', async () => {
    events = [event(1)];
    assert.strictEqual((await getRepoActivity(config('year')))[0].details[0].length, 1);
    events.push(event(2, 43, { actor_login: 'user-42' }));
    const [row] = await getRepoActivity(config('year'));
    assert.deepStrictEqual(row.details[0].map(tuple => tuple[2]).sort(), [42, 43]);
  });

  it('preserves COUNT(actor_id) summary semantics for nullable actor IDs', async () => {
    nullableActorId = true;
    events = [event(1, 42, { actor_id: null })];
    const [detailed] = await getRepoActivity(config('year'));
    const [plain] = await getRepoActivity(config('year', { options: { developerDetail: false } }));
    assert.deepStrictEqual(detailed.participants, [0]);
    assert.deepStrictEqual(detailed.participants, plain.participants);
    assert.deepStrictEqual(detailed.activity, plain.activity);
  });

  it('uses the latest login and repository name without splitting an actor', async () => {
    events[1] = event(2, 42, { actor_login: 'renamed-user', repo_name: 'lab/renamed' });
    const [row] = await getRepoActivity(config('year'));
    assert.strictEqual(row.name, 'lab/renamed');
    assert.strictEqual(row.details[0].length, 1);
    assert.strictEqual(row.details[0][0][0], 'renamed-user');
  });

  it('aggregates a contributor across repositories in a non-monthly organization bucket', async () => {
    events[1] = event(1, 42, { repo_id: 2, repo_name: 'lab/second' });
    const [row] = await getRepoActivity(config('quarter', { groupBy: 'org' }));
    assert.strictEqual(row.id, 7);
    assert.deepStrictEqual(row.details[0], [
      ['user-42', rounded(2 * issueScore), 42, 'GitHub', 2, 0, 0, 0, 0],
    ]);
  });

  for (const groupBy of ['org', 'Company']) {
    it(`preserves monthly cross-repository detail rows for ${groupBy}`, async () => {
      events[1] = event(1, 42, { repo_id: 2, repo_name: 'lab/second' });
      const [row] = await getRepoActivity(config('month', { groupBy }));
      assert.deepStrictEqual(row.details[0], [
        ['user-42', rounded(issueScore), 42, 'GitHub', 1, 0, 0, 0, 0],
        ['user-42', rounded(issueScore), 42, 'GitHub', 1, 0, 0, 0, 0],
      ]);
      assert.deepStrictEqual(row.details[1], []);
    });
  }

  it('keeps repository and organization scopes separate for non-monthly queries', async () => {
    events[1] = event(2, 42, { repo_id: 2, repo_name: 'other/second', org_id: 8, org_login: 'other' });
    for (const groupBy of [undefined, 'org']) {
      const rows = await getRepoActivity(config('year', { groupBy }));
      assert.deepStrictEqual(rows.map(row => row.id).sort((a, b) => a - b), groupBy ? [7, 8] : [1, 2]);
      for (const row of rows) {
        assert.strictEqual(row.details[0].length, 1);
        assert.strictEqual(row.details[0][0][1], rounded(issueScore));
        assert.strictEqual(row.details[0][0][4], 1);
      }
    }
    const selectedRepo = await getRepoActivity(config('year', {
      idOrNames: [{ platform: 'GitHub', repoIds: [1] }],
    }));
    assert.deepStrictEqual(selectedRepo.map(row => row.id), [1]);
    const selectedOrg = await getRepoActivity(config('year', {
      groupBy: 'org', idOrNames: [{ platform: 'GitHub', orgIds: [7] }],
    }));
    assert.deepStrictEqual(selectedOrg.map(row => row.id), [7]);
    assert.strictEqual(selectedOrg[0].details[0][0][4], 1);
  });

  it('respects project repository/org deduplication and keeps project labels separate', async () => {
    events[1] = event(2, 42, { repo_id: 2, repo_name: 'lab/second' });
    const rows = await getRepoActivity(config('year', { groupBy: 'Project' }));
    assert.deepStrictEqual(rows.map(row => row.id).sort(), ['lab-project', 'other-project']);
    const project = rows.find(row => row.id === 'lab-project');
    const other = rows.find(row => row.id === 'other-project');
    assert.deepStrictEqual(project.details[0], [
      ['user-42', rounded(2 * issueScore), 42, 'GitHub', 2, 0, 0, 0, 0],
    ]);
    assert.strictEqual(other.details[0].length, 1);
    assert.strictEqual(other.details[0][0][4], 1);
  });

  it('uses deterministic tuple ordering for tied scores at the top-100 cutoff', async () => {
    events = Array.from({ length: 101 }, (_, index) => event(1, index + 1, { actor_login: 'same-login' }));
    const [first] = await getRepoActivity(config('year'));
    events.reverse();
    const [reversed] = await getRepoActivity(config('year'));
    assert.deepStrictEqual(first.details, reversed.details);
    assert.deepStrictEqual(first.details[0].map(tuple => tuple[2]), Array.from({ length: 100 }, (_, index) => index + 1));
  });

  it('preserves summary precision independently of two-decimal detail scores', async () => {
    for (const precision of [0, 1, 3]) {
      const [row] = await getRepoActivity(config('quarter', { precision }));
      assert.deepStrictEqual(row.activity, [precision === 1 ? 3 : rounded(2 * issueScore)]);
      assert.strictEqual(row.details[0][0][1], rounded(2 * issueScore));
    }
  });

  it('separates years and fills leading and trailing empty yearly buckets', async () => {
    events[1] = event(1, 42, { created_at: '2026-01-10 12:00:00' });
    const [row] = await getRepoActivity(config('year', { startYear: 2024, startMonth: 12, endYear: 2027, endMonth: 1 }));
    assert.deepStrictEqual(row.details.map(bucket => bucket.length), [0, 1, 1, 0]);
    assert.deepStrictEqual(row.activity, [0, rounded(issueScore), rounded(issueScore), 0]);
  });

  it('keeps platforms distinct when numeric actor IDs collide in a label', async () => {
    events[1] = event(2, 42, { platform: 'Gitee' });
    const [row] = await getRepoActivity(config('year', {
      groupBy: 'Company', idOrNames: [{ platform: 'GitHub', repoIds: [1] }, { platform: 'Gitee', repoIds: [1] }],
    }));
    assert.strictEqual(row.platform, 'All');
    assert.deepStrictEqual(row.details[0].map(tuple => `${tuple[3]}:${tuple[2]}`).sort(),
      ['GitHub:42', 'Gitee:42']);
  });

  it('combines the same contributor across repositories in a label', async () => {
    events[1] = event(2, 42, { repo_id: 2, repo_name: 'lab/second' });
    const [row] = await getRepoActivity(config('year', { groupBy: 'Company' }));
    assert.strictEqual(row.id, 'lab-company');
    assert.strictEqual(row.details[0].length, 1);
    assert.strictEqual(row.details[0][0][4], 2);
  });

  it('ranks contributors by their full bucket score before applying the top-100 cap', async () => {
    // All of actor 999's individual monthly scores are below the other actors'.
    // Its combined score is higher, so it must survive the cutoff.
    events = [event(1, 999), event(2, 999)];
    for (let actor = 1; actor <= 100; actor++) {
      events.push(event(1, actor, { issue_id: 1 }), event(1, actor, { issue_id: 2 }));
    }
    const [row] = await getRepoActivity(config('year'));
    const details = row.details[0];
    assert.strictEqual(details.length, 100);
    assert.strictEqual(details[0][2], 999);
    assert.strictEqual(details[0][1], rounded(2 * issueScore));
    assert.strictEqual(new Set(details.map(tuple => `${tuple[3]}:${tuple[2]}`)).size, 100);
    for (let i = 1; i < details.length; i++) assert(details[i - 1][1] >= details[i][1]);
  });

  it('preserves summary fields with details enabled, including all five event counts', async () => {
    events = [event(1), event(2),
      event(1, 43, { type: 'IssueCommentEvent', action: 'created', issue_comment_id: 10 }),
      event(2, 43, { type: 'PullRequestEvent', action: 'opened', issue_id: 20 }),
      event(2, 43, { type: 'PullRequestReviewCommentEvent', action: 'created', pull_review_comment_id: 30 }),
      event(2, 43, { type: 'PullRequestEvent', action: 'closed', pull_merged: 1, issue_id: 40 }),
    ];
    for (const range of ['month', 'quarter', 'year'] as const) {
      for (const groupBy of [undefined, 'org', 'Company']) {
        const detailed = await getRepoActivity(config(range, { groupBy }));
        const plain = await getRepoActivity(config(range, { groupBy, options: { developerDetail: false } }));
        const withoutDetails = detailed.map(({ details, ...summary }) => summary);
        assert.deepStrictEqual(withoutDetails, plain.map(({ details, ...summary }) => summary));
      }
    }
    const [row] = await getRepoActivity(config('year'));
    const actor43 = row.details[0].find(tuple => tuple[2] === 43);
    assert.deepStrictEqual(actor43.slice(4), [0, 1, 1, 1, 1]);
  });

  it('preserves per-bucket limits and fills empty time buckets', async () => {
    events = [event(1), event(1, 43, { repo_id: 2, repo_name: 'lab/second' }),
      event(1, 43, { repo_id: 2, repo_name: 'lab/second', issue_id: 2 })];
    const rows = await getRepoActivity(config('month', { order: 'DESC', limit: 1, limitOption: 'each' }));
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].id, 2);
    assert.deepStrictEqual(rows[0].details.map(bucket => bucket.length), [1, 0]);
  });

  it('returns no rows for empty fixtures', async () => {
    events = [];
    assert.deepStrictEqual(await getRepoActivity(config('year')), []);
  });
});
