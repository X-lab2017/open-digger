import assert from 'assert';
import { copyFileSync, readFileSync } from 'fs';
import { join } from 'path';
import type { LabelRow, MonthlyOpenrank } from '../cron/labelChildren';
import { getLabelData } from '../labelDataUtils';

const domain = ':technology/cryptography';

interface ExportNode {
  id: string;
  type: string;
  label_type?: string;
  meta?: LabelRow['meta'];
  openrank?: MonthlyOpenrank;
  children?: ExportNode[];
}

// The exporter reads ClickHouse, but the reference files come from this checkout.
// Check the snapshot before copying them into the directory published by CI.
export function prepareCryptographyExport(directory: string) {
  const labels = new Map(getLabelData().map(label => [label.identifier, label]));
  const read = (id: string, file: string) =>
    JSON.parse(readFileSync(join(directory, id.slice(1), file), 'utf8'));

  function check(id: string, node: ExportNode) {
    const label = labels.get(id)!;
    assert.strictEqual(node.id, id);
    assert.strictEqual(node.label_type ?? node.type, label.type, id);
    assert(Array.isArray(label.meta?.cryptography?.algorithms), id);
    assert.deepStrictEqual(node.meta?.cryptography, label.meta.cryptography, id);
    if (label.type === 'Project') {
      const project = read(id, 'meta.json');
      assert.strictEqual(project.id, id);
      assert.deepStrictEqual(project.meta?.cryptography, label.meta.cryptography, id);
      if (node.openrank) {
        assert.strictEqual(read(id, 'openrank.json')[node.openrank.month], node.openrank.value, id);
      }
      return;
    }
    assert(label.children.length > 0, id);
    const children = node.children ?? [];
    assert.strictEqual(children.length, label.children.length, id);
    label.children.forEach((child, index) => check(child, children[index]));
  }

  check(domain, read(domain, 'meta.json'));
  const path = domain.slice(1);
  for (const file of ['README.md', 'algorithms.tsv', 'coverage.tsv', 'evidence.tsv']) {
    copyFileSync(join(__dirname, '../../labeled_data', path, file), join(directory, path, file));
  }
}

if (require.main === module) {
  const directory = process.env.LABEL_EXPORT_PATH;
  if (!directory) throw new Error('LABEL_EXPORT_PATH is required');
  prepareCryptographyExport(directory);
}
