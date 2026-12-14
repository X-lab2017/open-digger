import assert from 'assert';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Task } from '../src/cron';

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
      if (sql.includes('FROM labels')) {
        emit([id, 'Example', '', '', '', 'Project']);
        emit([':projects/empty', 'Empty', '', '', '', 'Project']);
      } else if (sql.includes('FROM label_hierarchy')) {
        emit([id, [[':companies/org', 'Org', '', 'Company']]]);
      } else if (sql.includes('FROM global_openrank')) {
        emit([id, [['GitHub', 'org/example']]]);
      } else if (sql.includes('FROM normalized_community_openrank')) {
        emit([id, [['China', '中国', '2', '3.5']]]);
      } else throw new Error('Unexpected query: ' + sql);
    };
    await task.callback('manual', ['--labels-only']);
    assert.deepStrictEqual(readdirSync(dir), ['projects']);
    const read = (file: string) => JSON.parse(readFileSync(join(dir, 'projects', file), 'utf8'));
    assert.strictEqual(read('example/openrank.json')['2015-01'], 42);
    const meta = read('example/meta.json');
    assert.strictEqual(meta.label_type, 'Project');
    assert.strictEqual(meta.labels[0].id, ':companies/org');
    assert.strictEqual(meta.repos[0].name, 'org/example');
    assert.strictEqual(meta.contributions[0].developers, 2);
    assert.strictEqual(read('empty/meta.json').name, 'Empty');
  });

  it('rejects failed metrics before publishing partial data', async () => {
    db.query = async () => { throw new Error('Metric failed'); };
    await assert.rejects(task.callback('manual', ['--labels-only']), /Metric failed/);
  });

  it('rejects unknown options instead of starting the full export', async () => {
    await assert.rejects(task.callback('manual', ['--typo']), /Usage/);
  });
});
