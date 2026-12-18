import assert from 'assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { basename, join } from 'path';
import { getPlatformData, getLabelData } from '../src/labelDataUtils';

describe('Label data test', () => {
  it('Should return correct label data', () => {
    const labelData = getLabelData();
    assert.strictEqual(labelData.length > 0, true);
  });
  it('Should return correct GitHub data', () => {
    const companyData = getPlatformData(['Company']);
    assert.strictEqual(companyData.length > 0, true);
  });
  it('keeps cryptography categories, algorithm IDs and project evidence consistent', () => {
    const root = ':technology/cryptography';
    const labels = new Map(getLabelData().map(row => [row.identifier, row]));
    const table = (name: string) => readFileSync(
      join(__dirname, '../labeled_data', root.slice(1), name + '.tsv'), 'utf8',
    ).trim().split(/\r?\n/).slice(1).map(line => line.split('\t'));
    const vocabulary = new Set(table('algorithms').map(([id]) => id));
    const evidence = new Map<string, Set<string>>();
    for (const [id, algorithm, kind, source] of table('evidence')) {
      assert(vocabulary.has(algorithm), algorithm);
      assert(labels.get(id)?.meta.cryptography.evidence.includes(kind), id);
      assert.match(source, /^https?:\/\//);
      if (!evidence.has(id)) evidence.set(id, new Set());
      evidence.get(id)!.add(algorithm);
    }
    const projects = new Set<string>();
    function visit(id: string, depth: number): string[] {
      const label = labels.get(id)!;
      assert(label.description && label.description_zh, id);
      assert.strictEqual(label.type, depth === 3 ? 'Project' : 'Tech-' + depth, id);
      const { algorithms, evidence: kinds } = label.meta.cryptography;
      if (label.type === 'Project') {
        assert(!projects.has(id), id);
        projects.add(id);
        assert.deepStrictEqual(algorithms, [...(evidence.get(id) ?? [])].sort(), id);
        assert.strictEqual(kinds.includes('unconfirmed'), algorithms.length === 0, id);
      } else {
        assert(label.children.length, id);
        const children = label.children.flatMap(child => visit(child, depth + 1));
        assert.deepStrictEqual(algorithms, [...new Set(children)].sort(), id);
      }
      return algorithms;
    }
    assert.deepStrictEqual(new Set(visit(root, 0)), vocabulary);
    for (const [key, id] of table('coverage')) {
      if (id === 'unavailable') continue;
      assert(projects.has(id), id);
      assert.strictEqual(labels.get(id)!.meta.cryptography.cbom_project, key);
    }
  });
  it('Should report the chain of cyclic label references', () => {
    const directory = mkdtempSync(join(__dirname, '../labeled_data/test-cycle-'));
    const parent = `:${basename(directory)}`;
    const writeLabel = (file: string, reference: string) => {
      writeFileSync(join(directory, file), `name: Test\ntype: Project\ndata:\n  labels:\n    - '${reference}'\n`);
    };
    try {
      writeLabel('index.yml', 'child');
      writeLabel('child.yml', parent);
      assert.throws(() => getLabelData(), (error: Error) => {
        const child = `${parent}/child`;
        assert.ok([
          `Cyclic label reference: ${parent} -> ${child} -> ${parent}`,
          `Cyclic label reference: ${child} -> ${parent} -> ${child}`,
        ].includes(error.message), error.message);
        return true;
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('Should work with injected label data', () => {
    const labelData = getLabelData([{
      identifier: ':inject1',
      type: 'Injected',
      name: 'inject1'
    }, {
      identifier: ':inject2',
      type: 'Injected',
      name: 'inject2'
    }]);
    assert.strictEqual(labelData.filter(l => l.type === 'Injected').length, 2);
  });
  it('Should work with injected GitHub data', () => {
    const labelData = getPlatformData(['Injected'], [{
      identifier: ':inject1',
      type: 'Injected',
      name: 'inject1',
      platforms: [{
        name: 'GitHub',
        type: 'Code Hosting',
        orgs: [{ id: 1, name: '1' }],
        repos: [{ id: 1, name: '1' }],
        users: [{ id: 1, name: '1' }],
      }],
    }, {
      identifier: ':inject2',
      type: 'Injected',
      name: 'inject2',
      platforms: [{
        name: 'GitHub',
        type: 'Code Hosting',
        orgs: [{ id: 2, name: '2' }],
        repos: [{ id: 2, name: '2' }],
        users: [{ id: 2, name: '2' }],
      }],
    }]);
    assert.strictEqual(labelData.find(p => p.name === 'GitHub')?.orgs.length, 2);
    assert.strictEqual(labelData.find(p => p.name === 'GitHub')?.repos.length, 2);
    assert.strictEqual(labelData.find(p => p.name === 'GitHub')?.users.length, 2);
  });
});
