import assert from 'assert';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { windowMonths, writeSnapshot } from '../src/scripts/openGalaxy';
import type { ContributorRow, GalaxySource } from '../src/scripts/openGalaxy/queries';
import { buildSnapshot } from '../src/scripts/openGalaxy/snapshot';

const months = windowMonths('2026-11');
const a = ':projects/alpha', b = ':projects/beta', c = ':projects/gamma';
const ai = ':technology/ai', apps = ':technology/application_software', agentic = ':technology/agentic_ai';
const company = ':companies/example', foundation = ':foundations/example';
const label = (identifier: string, type: string, parents: string[] = []) => ({
  identifier, type, name: identifier.slice(1), parents, children: [], platforms: [],
});
const platform = (name: string) => ({
  name, type: 'Code Hosting', orgs: [{ id: 10, name: 'example' }], repos: [], users: [],
});
const labels = [
  label(ai, 'Tech-0'), label(apps, 'Tech-0'), label(agentic, 'Tech-0'),
  label(company, 'Company'), label(foundation, 'Foundation'),
  label(':technology/sub', 'Tech-1', [agentic, company]),
  { ...label(a, 'Project', [ai, apps, agentic, company, ':technology/sub']),
    platforms: [platform('GitHub')], description_zh: '示例' },
  { ...label(b, 'Project', [apps, ai, foundation]), platforms: [platform('GitHub')] },
  { ...label(c, 'Project'), platforms: [platform('Gitee')] },
];

function source(overrides: Partial<GalaxySource> = {}): GalaxySource {
  return {
    ranks: async () => [
      { pid: b, m: 202601, score: 4 },
      { pid: a, m: 202611, score: 3 },
      { pid: a, m: 202512, score: 2 },
      { pid: c, m: 202611, score: 0.00001 },
      { pid: ':projects/inactive', m: 202611, score: 0 },
    ],
    contrib: async () => [],
    volume: async () => [],
    async *activity() {},
    users: async () => [],
    useract: async () => [],
    ...overrides,
  };
}

function contribution(pid: string, uid: string, score: number, pl = 'GitHub'): ContributorRow {
  return { pid, pl, uid, login: 'example-' + uid, score, d: [[202601, score]] };
}

describe('OpenGalaxy snapshots', () => {
  it('uses the full trailing year, including the given month and crossing year boundaries', () => {
    assert.deepStrictEqual(months, [
      '2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-05',
      '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11',
    ]);
    assert.strictEqual(windowMonths('2024-02')[0], '2023-03');
    assert.strictEqual(windowMonths('2026-12')[0], '2026-01');
    for (const bad of ['2026-2', '2026-00', '2026-13', '2026-11-01', '../2026-11']) {
      assert.throws(() => windowMonths(bad), /YYYY-MM/);
    }
  });

  it('filters only the two excluded domains, retains projects and deduplicates ancestor paths', async () => {
    const { graph, counts } = await buildSnapshot(source(), months, labels);
    assert.strictEqual(counts.projects, 3);
    assert.deepStrictEqual(graph.projects.map(p => [p.id, p.score]), [[a, 5], [b, 4], [c, 0.00001]]);
    const [alpha, beta, gamma] = graph.projects;
    assert.deepStrictEqual(alpha.domains, [agentic]);
    assert.deepStrictEqual(alpha.initiators, [company]);
    assert.deepStrictEqual(beta.domains, []);
    assert.deepStrictEqual(beta.foundations, [foundation]);
    assert.deepStrictEqual(Object.keys(graph.labels).sort(), [agentic, company, foundation].sort());
    assert.deepStrictEqual([alpha.overlap, beta.overlap, gamma.overlap], [true, true, false]);
    assert.ok(graph.projects.every(p => p.position.length === 3 && p.position.every(Number.isFinite)));
  });

  it('ranks before rounding, limits each project, and shares accounts by platform and numeric ID', async () => {
    const contributors = [
      ...Array.from({ length: 18 }, (_, i) => contribution(a, String(117 - i), 1)),
      contribution(a, '10', 5.01), contribution(a, '2', 5.01), contribution(a, '33', 5.02),
      contribution(b, '2', 7), contribution(b, '2', 6, 'Gitee'),
      contribution(c, '44', 0), contribution(':projects/inactive', '55', 100),
    ];
    const { graph, counts, buckets } = await buildSnapshot(source({
      contrib: async () => contributors,
      users: async keys => {
        assert.strictEqual(keys.length, 21);
        assert.ok(!keys.some(k => k.uid === '117'));
        return [{ pl: 'GitHub', uid: '2', login: 'renamed', d: [[202611, 3], [202512, 1]] }];
      },
      useract: async () => [{ pl: 'GitHub', uid: '2', vals: [[202601, 2.5]] }],
    }), months, labels);
    assert.strictEqual(counts.developers, 21);
    assert.strictEqual(counts.contributions, 22);
    const [alpha, beta] = graph.projects;
    assert.strictEqual(alpha.contributors.length, 20);
    const ranked = alpha.contributors.map(([user]) => graph.developers[user][1]);
    assert.deepStrictEqual(ranked.slice(0, 3), ['33', '2', '10']);
    assert.strictEqual(ranked[19], '116');
    const [[shared], [other]] = beta.contributors;
    assert.strictEqual(alpha.contributors[1][0], shared);
    assert.deepStrictEqual(graph.developers[shared].slice(0, 4), ['GitHub', '2', 'renamed', 4]);
    assert.deepStrictEqual(graph.developers[other].slice(0, 4), ['Gitee', '2', 'example-2', null]);
    const detail = buckets[(counts.projects + shared) % buckets.length]['GitHub:2'];
    assert.deepStrictEqual(detail.openrank, [1, ...Array(10).fill(null), 3]);
    assert.strictEqual(detail.activity[1], 2.5);
    assert.strictEqual(detail.contributions![a][1], 5.01);
    assert.strictEqual(detail.contributions![b][1], 7);
  });

  it('counts each matched project once, removes shared sources, and projects non-ranked accounts', async () => {
    const { graph, counts, buckets } = await buildSnapshot(source({
      volume: async () => [{ pid: a, m: 202512, participants: '15', items: '123' }],
      async *activity() {
        yield [
          { project_ids: [a, a, b, c], pl: 'GitHub', m: 202512, activity: 50, actors: [['7', 50]] },
          { project_ids: [a, a], pl: 'GitHub', m: 202512, activity: 4, actors: [['8', 4]] },
        ];
        yield [{ project_ids: [b], pl: 'GitHub', m: 202611, activity: 9, actors: [['8', 9]] }];
      },
    }), months, labels);
    assert.deepStrictEqual(counts, { projects: 3, developers: 0, contributions: 0, pairs: 1, overview: 0 });
    assert.deepStrictEqual(graph.projects.map(p => p.nearby), [[1], [0], []]);
    assert.strictEqual(buckets[0][a].activity[0], 54);
    assert.strictEqual(buckets[1][b].activity[11], 9);
    assert.strictEqual(buckets[0][a].participants![0], 15);
    assert.strictEqual(buckets[0][a].items![0], 123);
    assert.strictEqual(buckets[0][a].descriptionZh, '示例');
  });

  it('writes a stable version and all detail shards, keeping previous versions readable', async () => {
    const many = Array.from({ length: 66 }, (_, i) => label(':projects/group_' + i, 'Project'));
    const data = await buildSnapshot(source({
      ranks: async () => many.map((l, i) => ({ pid: l.identifier, m: 202601, score: i + 1 })),
    }), months, many);
    const dir = mkdtempSync(join(tmpdir(), 'open-galaxy-test-'));
    try {
      const manifest = writeSnapshot(dir, data);
      const version = join(dir, manifest.version);
      const read = (...files: string[]) => JSON.parse(readFileSync(join(...files), 'utf8'));
      assert.match(manifest.version, /^2026-11-[0-9a-f]{16}$/);
      assert.strictEqual(manifest.schema, 1);
      assert.strictEqual(manifest.buckets, 64);
      assert.deepStrictEqual(manifest.months, months);
      assert.deepStrictEqual(manifest.counts, data.counts);
      assert.deepStrictEqual(read(dir, 'manifest.json'), manifest);
      assert.deepStrictEqual(read(version, 'graph.json'), data.graph);
      assert.strictEqual(readdirSync(join(version, 'details')).length, manifest.buckets);
      const firstShard = () => read(version, 'details', '0.json');
      assert.deepStrictEqual(Object.keys(firstShard()), [data.graph.projects[0].id, data.graph.projects[64].id]);
      assert.strictEqual(writeSnapshot(dir, data).version, manifest.version);
      const id = data.graph.projects[0].id;
      data.buckets[0][id].description = 'Updated metadata';
      const next = writeSnapshot(dir, data);
      assert.notStrictEqual(next.version, manifest.version);
      assert.deepStrictEqual(read(dir, 'manifest.json'), next);
      assert.strictEqual(firstShard()[id].description, undefined);
      assert.strictEqual(read(dir, next.version, 'details', '0.json')[id].description, 'Updated metadata');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects empty, unknown, duplicate and out-of-window data before publication', async () => {
    const build = (overrides: Partial<GalaxySource>) => buildSnapshot(source(overrides), months, labels);
    const rank = { pid: a, m: 202601, score: 1 };
    const row = contribution(a, '1', 2);
    await assert.rejects(build({ ranks: async () => [] }), /empty/);
    await assert.rejects(build({ ranks: async () => [{ ...rank, pid: ':projects/unknown' }] }), /missing locally/);
    await assert.rejects(build({ ranks: async () => [rank, rank] }), /Duplicate project rank/);
    await assert.rejects(build({ ranks: async () => [{ ...rank, m: 202612 }] }), /outside/);
    await assert.rejects(build({ ranks: async () => [{ ...rank, score: NaN }] }), /Non-finite/);
    await assert.rejects(build({ contrib: async () => [row, row] }), /Duplicate project contributor/);
    await assert.rejects(build({ contrib: async () => [{ ...row, d: [...row.d, ...row.d] }] }), /Duplicate monthly/);
  });
});
