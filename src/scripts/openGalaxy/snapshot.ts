import type { getLabelData } from '../../labelDataUtils';
import type { GalaxySource, Account, ContributorRow } from './queries';
import { ActivityGraph, layoutProjects, layoutDevelopers, selectEdges, Point } from './layout';

type Labels = ReturnType<typeof getLabelData>;
type Series = (number | null)[];
interface Detail {
  openrank: Series;
  activity: Series;
  participants?: Series;
  items?: Series;
  contributions?: Record<string, Series>;
  description?: string;
  descriptionZh?: string;
}

const excluded = new Set([':technology/ai', ':technology/application_software']);
const initiators = new Set(['Company', 'University-0', 'Institution-0']);
const nameOf = (l: Labels[number]) => ({ name: String(l.name), nameZh: String(l.name_zh || '') });

function metadata(labels: Labels) {
  const byId = new Map(labels.map(l => [l.identifier, l]));
  const dictionary: Record<string, ReturnType<typeof nameOf>> = {};
  const seen = new Map<string, string>();
  const overlap = new Set<string>();
  for (const label of labels) {
    if (label.type !== 'Project') continue;
    const entities = new Set<string>();
    for (const p of label.platforms) {
      for (const kind of ['orgs', 'repos'] as const) {
        for (const e of p[kind]) entities.add([p.name, kind, e.id].join(':'));
      }
    }
    if (!entities.size) continue;
    const scope = [...entities].sort().join('|');
    const other = seen.get(scope);
    if (other) overlap.add(other).add(label.identifier);
    else seen.set(scope, label.identifier);
  }
  function project(id: string) {
    const l = byId.get(id);
    if (!l || l.type !== 'Project') throw Error('Project label missing locally: ' + id);
    // Breadth first, with stable IDs breaking ties for the primary color.
    const ancestors = new Set<string>();
    const result = { domains: [] as string[], initiators: [] as string[], foundations: [] as string[] };
    let level = l.parents.slice();
    while (level.length) {
      const next: string[] = [];
      for (const parent of level.sort()) {
        if (ancestors.has(parent)) continue;
        ancestors.add(parent);
        const a = byId.get(parent)!;
        next.push(...a.parents);
        if (a.type === 'Tech-0' && !excluded.has(parent)) result.domains.push(parent);
        else if (initiators.has(a.type)) result.initiators.push(parent);
        else if (a.type === 'Foundation') result.foundations.push(parent);
        else continue;
        dictionary[parent] = nameOf(a);
      }
      level = next;
    }
    return {
      info: { id, ...nameOf(l), ...result, overlap: overlap.has(id) },
      description: l.description, descriptionZh: l.description_zh,
    };
  }
  return { project, dictionary };
}

function compact(value: number) {
  if (!Number.isFinite(value)) throw Error('Non-finite OpenGalaxy value');
  return Number(value.toFixed(6));
}

function total(values: Series) {
  if (values.every(v => v === null)) return null;
  return values.reduce<number>((acc, v) => acc + (v ?? 0), 0);
}

const key = ({ pl, uid }: Account) => pl + ':' + uid;
const blank = (): Series => Array(12).fill(null);
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export async function buildSnapshot(
  source: GalaxySource, months: string[], labels: Labels, previous?: Map<string, Point>,
) {
  const meta = metadata(labels);
  const monthIds = months.map(m => Number(m.replace('-', '')));
  const monthIndex = (m: number) => {
    const i = monthIds.indexOf(m);
    if (i < 0) throw Error('Month outside OpenGalaxy window: ' + m);
    return i;
  };
  function series(entries: [number, number][]) {
    const result = blank();
    for (const [m, v] of entries) {
      const i = monthIndex(m);
      if (result[i] !== null) throw Error('Duplicate monthly metric');
      result[i] = compact(v);
    }
    return result;
  }
  const scores = new Map<string, number>();
  const details = new Map<string, Detail>();
  for (const { pid, m, score } of await source.ranks()) {
    if (score <= 0) continue;
    if (!details.has(pid)) details.set(pid, { openrank: blank(), activity: blank(), participants: blank(), items: blank() });
    const values = details.get(pid)!.openrank;
    const i = monthIndex(m);
    if (values[i] !== null) throw Error('Duplicate project rank');
    values[i] = compact(score);
    scores.set(pid, (scores.get(pid) ?? 0) + score);
  }
  if (!scores.size) throw Error('Refusing to export an empty OpenGalaxy snapshot');
  const ids = [...scores.keys()].sort((a, b) => scores.get(b)! - scores.get(a)! || compare(a, b));
  const index = new Map(ids.map((id, i) => [id, i]));
  const rows: ContributorRow[][] = ids.map(() => []);
  for (const row of await source.contrib()) {
    if (!Number.isFinite(row.score)) throw Error('Invalid contributor score');
    const i = index.get(row.pid);
    if (i !== undefined && row.score > 0) rows[i].push(row);
  }
  const users: Account[] = [];
  const userIndex = new Map<string, number>();
  const logins: string[] = [];
  const links: { project: number; rank: number; score: number }[][] = [];
  const contributors = rows.map((list, project) => {
    list.sort((a, b) => b.score - a.score || compare(a.pl, b.pl) || a.uid.length - b.uid.length || compare(a.uid, b.uid));
    return list.slice(0, 20).map((r, i) => {
      const id = key(r);
      if (!userIndex.has(id)) {
        userIndex.set(id, users.length);
        users.push({ pl: r.pl, uid: r.uid });
        logins.push(r.login);
        links.push([]);
        details.set(id, { openrank: blank(), activity: blank(), contributions: {} });
      }
      const user = userIndex.get(id)!;
      const data = details.get(id)!.contributions!;
      if (data[r.pid]) throw Error('Duplicate project contributor');
      data[r.pid] = series(r.d);
      links[user].push({ project, rank: i + 1, score: r.score });
      return [user, r.score];
    });
  });
  for (const r of await source.volume()) {
    const item = details.get(r.pid);
    if (!item) continue;
    const i = monthIndex(r.m);
    if (item.participants![i] !== null) throw Error('Duplicate project volume');
    item.participants![i] = compact(Number(r.participants));
    item.items![i] = compact(Number(r.items));
  }
  const activity = new ActivityGraph();
  for await (const batch of source.activity()) {
    for (const r of batch) {
      const matched = [...new Set(r.project_ids)].filter(id => index.has(id));
      const projects = matched.map(id => index.get(id)!);
      const i = monthIndex(r.m);
      for (const id of matched) {
        const values = details.get(id)!.activity;
        values[i] = (values[i] ?? 0) + r.activity;
      }
      for (const [uid, value] of r.actors) activity.add(projects, r.pl + ':' + uid, value);
    }
  }
  for (const r of await source.users(users)) {
    if (r.login) logins[userIndex.get(key(r))!] = r.login;
    details.get(key(r))!.openrank = series(r.d);
  }
  for (const r of await source.useract(users)) details.get(key(r))!.activity = series(r.vals);

  const pairs = activity.pairs();
  const { overview, nearby } = selectEdges(ids.length, pairs);
  const positions = layoutProjects(ids, pairs, previous);
  const userPoints = layoutDevelopers(positions, links);
  const projects = ids.map((id, i) => {
    const { info, description, descriptionZh } = meta.project(id);
    const detail = details.get(id)!;
    detail.description = description;
    detail.descriptionZh = descriptionZh;
    detail.activity = detail.activity.map(v => v === null ? null : compact(v));
    return { ...info, score: scores.get(id)!, position: positions[i].map(compact), contributors: contributors[i], nearby: nearby[i] };
  });
  // Compact tuples keep the initial download small. All indices are local to this version.
  const developers = users.map((u, i) => {
    const score = total(details.get(key(u))!.openrank);
    return [u.pl, u.uid, logins[i] || u.uid, score === null ? null : compact(score), ...userPoints[i].map(compact)];
  });
  const counts = {
    projects: ids.length, developers: users.length, contributions: links.reduce((n, l) => n + l.length, 0),
    pairs: pairs.length, overview: overview.length,
  };
  const graph = { labels: meta.dictionary, projects, developers, overview };
  const buckets: Record<string, Detail>[] = Array.from({ length: 64 }, () => ({}));
  [...ids, ...users.map(key)].forEach((id, i) => { buckets[i % buckets.length][id] = details.get(id)!; });
  return { months, counts, graph, buckets };
}
