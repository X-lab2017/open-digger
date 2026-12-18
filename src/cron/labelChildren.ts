interface Label {
  id: string;
  type: string;
  name: string;
  name_zh: string;
  description?: string;
  description_zh?: string;
  meta?: Record<string, unknown>;
}

// labels.data also feeds metric aggregation and location matching. Reserve
// top-level keys only. The structure of each public field belongs to its consumer.
const internalMetaKeys = new Set(['internal', 'deduplicate_org_repos', 'includes', 'developers']);

export function parsePublicLabelMeta(data: string): Label['meta'] {
  if (!data) return;
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const fields = Object.entries(raw).filter(([key]) => !key.startsWith('_') && !internalMetaKeys.has(key));
  return fields.length ? Object.fromEntries(fields) : undefined;
}

export interface LabelRow extends Label {
  children: string[];
}

export interface MonthlyOpenrank {
  month: string;
  value: number;
}

interface Child extends Label {
  openrank?: MonthlyOpenrank;
  children?: Child[];
  initiators?: Label[];
  owner?: string;
}

function summary({ id, type, name, name_zh }: Label): Label {
  return { id, type, name, name_zh };
}

// Use direct edges: label_hierarchy also contains indirect ancestors, which
// would incorrectly place every project at the top level of its domain.
export function buildLabelChildren(
  rows: Map<string, LabelRow>, owners: Map<string, string>, projectOpenrank: ReadonlyMap<string, MonthlyOpenrank>,
) {
  const parents = new Map<string, string[]>();
  for (const row of rows.values()) {
    for (const id of new Set(row.children)) {
      if (!rows.has(id)) throw new Error(`Unknown child label ${id} of ${row.id}`);
      const ids = parents.get(id) ?? [];
      ids.push(row.id);
      parents.set(id, ids);
    }
  }
  for (const ids of parents.values()) ids.sort();

  function initiators(id: string): Label[] {
    // Breadth-first order lets clients prefer a project's own foundation
    // over an umbrella foundation. Keep other affiliations for the client.
    const seen = new Set(parents.get(id));
    const result: Label[] = [];
    for (const key of seen) {
      const label = rows.get(key)!;
      if (/^(Foundation|Community|Institution|Agency|University|Company)(-\d+)?$/.test(label.type)) {
        result.push(summary(label));
      }
      for (const parent of parents.get(key) ?? []) seen.add(parent);
    }
    return result;
  }

  const built = new Map<string, Child>();
  const visiting = new Set<string>();
  function expand(id: string): Child {
    const cached = built.get(id);
    if (cached) return cached;
    if (visiting.has(id)) throw new Error(`Cyclic child label: ${id}`);
    visiting.add(id);
    const label = rows.get(id)!;
    const node: Child = summary(label);
    if (label.meta) node.meta = label.meta;
    // Keep project and initiator summaries compact when embedding them in many trees.
    if (label.type.startsWith('Tech-')) {
      if (label.description) node.description = label.description;
      if (label.description_zh) node.description_zh = label.description_zh;
    }
    if (label.type === 'Project') {
      const score = projectOpenrank.get(id);
      if (score) node.openrank = score;
      node.initiators = initiators(id);
      if (!node.initiators.length && owners.has(id)) node.owner = owners.get(id);
    }
    if (label.children.length) node.children = Array.from(new Set(label.children), expand);
    visiting.delete(id);
    built.set(id, node);
    return node;
  }

  return (id: string) => expand(id).children ?? [];
}
