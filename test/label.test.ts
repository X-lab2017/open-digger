import assert from 'assert';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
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
