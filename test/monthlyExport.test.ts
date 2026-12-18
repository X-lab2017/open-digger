import assert from 'assert';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Task } from '../src/cron';
import { parsePublicLabelMeta } from '../src/cron/labelChildren';

const task: Task = require('../src/cron/tasks/monthlyExport');
const db = require('../src/db/clickhouse');

describe('Monthly label export', () => {
  const { query, queryStream } = db;
  const originalPath = process.env.LABEL_EXPORT_PATH;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'label-export-'));
    process.env.LABEL_EXPORT_PATH = dir;
    db.queryStream = async (sql: string) => { throw new Error('Unexpected query: ' + sql); };
  });

  afterEach(() => {
    Object.assign(db, { query, queryStream });
    if (originalPath === undefined) delete process.env.LABEL_EXPORT_PATH;
    else process.env.LABEL_EXPORT_PATH = originalPath;
    rmSync(dir, { recursive: true, force: true });
  });

  it('exports label metrics and metadata without running repository or user exports', async () => {
    const id = ':projects/example';
    db.query = async (sql: string) => {
      assert.match(sql, /flatten_labels/);
      if (sql.includes('FROM global_openrank AS events') && sql.includes('label_Project')) {
        return [[id, '', 'Example', [42]]];
      }
      return [];
    };
    db.queryStream = async (sql: string, emit: (row: any[]) => void) => {
      if (sql.includes('children, data FROM labels')) {
        emit([id, 'Example', '', '', '', 'Project', []]);
        emit([':projects/empty', 'Empty', '', '', '', 'Project', []]);
      } else if (sql.includes('FROM label_hierarchy')) {
        emit([id, [[':companies/org', 'Org', '', 'Company']]]);
      } else if (sql.includes('FROM global_openrank')) {
        emit([id, [['GitHub', 'org/example']]]);
      } else if (sql.includes('FROM normalized_community_openrank')) {
        assert.match(sql, /NOT IN .*project_id[\s\S]*deduplicate_org_repos/);
        emit([id, [['China', '中国', '2', '3.5']]]);
      } else throw new Error('Unexpected query: ' + sql);
    };
    await task.callback('manual', ['--labels-only']);
    assert.deepStrictEqual(readdirSync(dir), ['projects']);
    const read = (file: string) => JSON.parse(readFileSync(join(dir, 'projects', file), 'utf8'));
    assert.strictEqual(read('example/openrank.json')['2015-01'], 42);
    const meta = read('example/meta.json');
    assert.strictEqual(meta.label_type, 'Project');
    assert.deepStrictEqual(meta.children, []);
    assert.strictEqual(meta.labels[0].id, ':companies/org');
    assert.strictEqual(meta.repos[0].name, 'org/example');
    assert.strictEqual(meta.contributions[0].developers, 2);
    assert.strictEqual(read('empty/meta.json').name, 'Empty');
  });

  it('preserves shared projects, direct projects and their initiators across nested categories', async () => {
    const root = ':technology/domain';
    const group = root + '/group';
    const section = group + '/section';
    const shared = ':projects/shared';
    const direct = ':projects/direct';
    const unowned = ':projects/unowned';
    const foundation = ':foundations/umbrella';
    const affiliate = foundation + '/affiliate';
    const parent = { id: root, name: 'Domain', name_zh: '领域', type: 'Tech-0' };
    const types = ['Company', 'Community', 'Institution-0', 'Institution-1', 'University-0', 'University-1', 'Agency-0', 'Agency-1'];
    const entities = types.map(type => ({ id: ':entities/' + type, name: type, name_zh: '', type }));

    const end = new Date();
    end.setDate(0);
    const month = end.getFullYear() + '-' + String(end.getMonth() + 1).padStart(2, '0');
    const months = (end.getFullYear() - 2015) * 12 + end.getMonth() + 1;
    db.query = async (sql: string) => {
      if (!sql.includes('FROM global_openrank AS events') || !sql.includes('label_Project')) return [];
      const series = (score: number) => sql.includes("dateDiff('month'")
        ? [...Array(months - 2).fill(0), 900, score] : [5000];
      return [
        [shared, '', 'Shared', series(67.89)],
        [direct, '', 'Direct', series(12)],
        [unowned, '', 'Unknown', series(0)],
      ];
    };
    db.queryStream = async (sql: string, emit: (row: any[]) => void) => {
      if (sql.includes('children, data FROM labels')) {
        assert.doesNotMatch(sql, /WHERE type IN/i);
        emit([root, 'Domain', '领域', '', '', 'Tech-0', [direct, group]]);
        emit([group, 'Group', '分类', 'Group description', '分类说明', 'Tech-1', [section, shared, unowned]]);
        emit([section, 'Section', '分组', 'Section description', '分组说明', 'Tech-2', [shared]]);
        emit([shared, 'Shared', '共享项目', 'Project description', '项目说明', 'Project', []]);
        emit([direct, 'Direct', '', '', '', 'Project', []]);
        emit([unowned, 'Unknown', '', '', '', 'Project', []]);
        emit([foundation, 'Umbrella', '', '', '', 'Foundation', [affiliate]]);
        emit([affiliate, 'Affiliate', '子基金会', '', '', 'Foundation', [shared]]);
        for (const entity of entities) emit([entity.id, entity.name, '', '', '', entity.type, [shared]]);
      } else if (sql.includes('FROM label_hierarchy')) {
        emit([shared, [[parent.id, parent.name, parent.name_zh, parent.type]]]);
      } else if (sql.includes('FROM global_openrank')) {
        emit([direct, [['GitHub', 'owner/direct'], ['GitHub', 'other/repo']]]);
      } else if (!sql.includes('FROM normalized_community_openrank')) throw new Error('Unexpected query: ' + sql);
    };

    await task.callback('manual', ['--labels-only']);
    const read = (id: string) => JSON.parse(readFileSync(join(dir, id.slice(1), 'meta.json'), 'utf8'));
    const [project, category] = read(root).children;
    assert.strictEqual(project.id, direct);
    assert.deepStrictEqual(project.initiators, []);
    assert.strictEqual(project.owner, 'owner');
    assert.strictEqual(category.type, 'Tech-1');
    assert.strictEqual(category.name_zh, '分类');
    assert.strictEqual(category.description, 'Group description');
    assert.strictEqual(category.description_zh, '分类说明');
    const [nested, item, unmatched] = category.children;
    assert.strictEqual(nested.type, 'Tech-2');
    assert.strictEqual(nested.description, 'Section description');
    assert.strictEqual(nested.description_zh, '分组说明');
    assert.strictEqual(item.description, undefined);
    assert.strictEqual(read(shared).description_zh, '项目说明');
    assert.deepStrictEqual(nested.children, [item]);
    const published = JSON.parse(readFileSync(join(dir, shared.slice(1), 'openrank.json'), 'utf8'));
    assert.strictEqual(published[month], 67.89);
    assert.deepStrictEqual(item.openrank, { month, value: published[month] });
    assert.deepStrictEqual(project.openrank, { month, value: 12 });
    assert.strictEqual(unmatched.openrank, undefined);
    assert.strictEqual(category.openrank, undefined);
    assert.strictEqual(item.id, shared);
    assert.strictEqual(item.type, 'Project');
    assert.strictEqual(item.name_zh, '共享项目');
    assert.deepStrictEqual(item.children ?? [], []);
    assert.deepStrictEqual(item.initiators.at(-1), { id: foundation, type: 'Foundation', name: 'Umbrella', name_zh: '' });
    assert.deepStrictEqual(new Set(item.initiators.slice(0, -1)), new Set([
      ...entities, { id: affiliate, type: 'Foundation', name: 'Affiliate', name_zh: '子基金会' },
    ]));
    assert.strictEqual(unmatched.id, unowned);
    assert.deepStrictEqual(unmatched.initiators, []);
    assert.strictEqual(unmatched.owner, undefined);
    assert.deepStrictEqual(read(shared).labels, [parent]);
    assert.deepStrictEqual(read(affiliate).children, [item]);
    assert.strictEqual(existsSync(join(dir, group.slice(1), 'meta.json')), false);
  });

  it('exports public metadata unchanged on labels and nested children, clearing stale values on refresh', async () => {
    const root = ':technology/domain';
    const group = root + '/group';
    const project = ':projects/example';
    const settings = { deduplicate_org_repos: true, internal: { limit: 10 }, _private: 'hidden' };
    const catalog = { version: '2', details: { includes: ['a', 'b'], values: [0, false, null, { key: 'value' }] } };
    let data = JSON.stringify({ ...catalog, ...settings });
    db.query = async () => [];
    db.queryStream = async (sql: string, emit: (row: any[]) => void) => {
      if (!sql.includes('children, data FROM labels')) return;
      emit([root, 'Domain', '', '', '', 'Tech-0', [group], '{"source":"catalog"}']);
      emit([group, 'Group', '', '', '', 'Tech-1', [project], '{"code":"01","internal":{"limit":5}}']);
      emit([project, 'Example', '', '', '', 'Project', [], data]);
      emit([':divisions/AD', 'Andorra', '', '', '', 'Division-0', [],
        '{"alpha2":"AD","includes":["Andorra"],"developers":[{"count":1}]}']);
    };
    const read = (id: string) => JSON.parse(readFileSync(join(dir, id.slice(1), 'meta.json'), 'utf8'));
    await task.callback('manual', ['--labels-only']);
    const domain = read(root);
    assert.deepStrictEqual(domain.meta, { source: 'catalog' });
    assert.deepStrictEqual(domain.children[0].meta, { code: '01' });
    assert.deepStrictEqual(domain.children[0].children[0].meta, catalog);
    assert.deepStrictEqual(read(project).meta, catalog);
    assert.deepStrictEqual(read(':divisions/AD').meta, { alpha2: 'AD' });

    data = JSON.stringify(settings);
    await task.callback('manual', ['--labels-only']);
    assert(!('meta' in read(project)));
    assert(!('meta' in read(root).children[0].children[0]));
  });

  it('omits empty, invalid and non-object label metadata', () => {
    for (const data of ['', '{}', '{', 'null', 'false', '42', '"text"', '["value"]']) {
      assert.strictEqual(parsePublicLabelMeta(data), undefined);
    }
  });

  for (const [kind, child, reason] of [
    ['missing', ':projects/unknown', /missing|unknown|not found/i],
    ['cyclic', ':technology/root', /cycl/i],
  ] as const) {
    it(`rejects a ${kind} child reference before publishing metadata`, async () => {
      db.query = async () => [];
      db.queryStream = async (sql: string, emit: (row: any[]) => void) => {
        if (sql.includes('children, data FROM labels')) emit([':technology/root', 'Root', '', '', '', 'Tech-0', [child]]);
      };
      await assert.rejects(task.callback('manual', ['--labels-only']), reason);
    });
  }

  it('rejects failed metrics before publishing partial data', async () => {
    db.query = async () => { throw new Error('Metric failed'); };
    await assert.rejects(task.callback('manual', ['--labels-only']), /Metric failed/);
  });

  it('rejects unknown options instead of starting the full export', async () => {
    await assert.rejects(task.callback('manual', ['--typo']), /Usage/);
  });
});
