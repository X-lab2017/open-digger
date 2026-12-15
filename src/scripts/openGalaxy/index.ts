import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { getLabelData } from '../../labelDataUtils';
import type { Point } from './layout';
import { createSource } from './queries';
import { buildSnapshot } from './snapshot';

export function windowMonths(end: string) {
  if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(end)) throw Error('Expected end month YYYY-MM');
  const [year, month] = end.split('-').map(Number);
  return Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(year, month - 12 + i, 1)).toISOString().slice(0, 7));
}

function previousLayout(out: string, end: string) {
  const path = join(out, 'manifest.json');
  if (!existsSync(path)) return;
  const { version, months } = JSON.parse(readFileSync(path, 'utf8'));
  if (months[11] >= end || !/^\d{4}-\d{2}-[a-f0-9]{16}$/.test(version)) return;
  const graph = JSON.parse(readFileSync(join(out, version, 'graph.json'), 'utf8'));
  const prior = new Map<string, Point>();
  for (const p of graph.projects) prior.set(p.id, p.position);
  return prior;
}

export function writeSnapshot(out: string, data: Awaited<ReturnType<typeof buildSnapshot>>) {
  const { months, counts, graph, buckets } = data;
  const files = new Map([['graph.json', JSON.stringify(graph)]]);
  buckets.forEach((bucket, i) => files.set('details/' + i + '.json', JSON.stringify(bucket)));
  const hash = createHash('sha256');
  const meta = { schema: 1, months, counts, buckets: buckets.length };
  hash.update(JSON.stringify(meta));
  for (const [name, content] of files) hash.update(name).update(content);
  const version = months[11] + '-' + hash.digest('hex').slice(0, 16);
  const manifest = { ...meta, version };
  const dir = join(out, version);
  mkdirSync(join(dir, 'details'), { recursive: true });
  function atomic(path: string, content: string) {
    const temp = path + '.' + process.pid + '.tmp';
    writeFileSync(temp, content);
    renameSync(temp, path);
  }
  for (const [name, content] of files) atomic(join(dir, name), content);
  atomic(join(out, 'manifest.json'), JSON.stringify(manifest));
  return manifest;
}

async function main() {
  const today = new Date(Date.now() + 8 * 3600 * 1000);
  const last = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const [end = last, directory = 'local_files/open_galaxy'] = process.argv.slice(2);
  const months = windowMonths(end);
  if (end > last) throw Error('OpenGalaxy requires a completed month');
  const out = resolve(directory);
  const prior = previousLayout(out, end);
  console.log('OpenGalaxy', months[0], 'to', end, '->', out);
  const data = await buildSnapshot(createSource(months), months, getLabelData(), prior);
  console.log(writeSnapshot(out, data));
}

if (require.main === module) main().catch(err => {
  console.error('OpenGalaxy export failed:', err.message);
  process.exitCode = 1;
});
