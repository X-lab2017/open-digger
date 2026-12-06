import { readdirSync, statSync } from 'fs';
import path from 'path';
import { readFileAsObj } from './utils';

export type PlatformNames = 'GitHub' | 'Gitee' | 'AtomGit' | 'GitLab.com' | 'GitLab.cn' | 'Gitea';

const labelInputDir = '../labeled_data';
const labelInputPath = path.join(__dirname, labelInputDir);

const checkKeysAndTypes = {
  labelTypes: new Set<string>([
    'Division-0', 'Division-1',
    'Company', 'Community', 'Project', 'Foundation',
    'University-0', 'University-1',
    'Agency-0', 'Agency-1',
    'Institution-0', 'Institution-1',
    'Tech-0', 'Tech-1', 'Tech-2', 'Tech-3', 'Domain-0',
    'Industry-0',
    'Bot'
  ]),
  labelKeys: new Set<string>([
    'labels', 'platforms'
  ]),
  platformsNames: new Set([
    'GitHub', 'Gitee', 'AtomGit', 'GitLab.com', 'GitLab.cn', 'Gitea',
  ]),
  platformTypes: new Set<string>([
    'Code Hosting'
  ]),
  platformKeys: new Set<string>([
    'repos', 'orgs', 'users'
  ]),
};

interface CodeHostingPlatformItem {
  id: number;
  name: string;
}

interface CodeHostingPlatformData {
  name: string;
  type: string;
  orgs: CodeHostingPlatformItem[],
  repos: CodeHostingPlatformItem[],
  users: CodeHostingPlatformItem[],
}

interface LabelItem {
  identifier: string;
  content: {
    name: string;
    name_zh?: string;
    description?: string;
    description_zh?: string;
    type: string;
    meta?: any;
    data: any;
  },
  parents: string[];
  children: string[];
  parsed: boolean;
  platforms: CodeHostingPlatformData[];
}

interface ParsedLabelItem {
  identifier: string;
  meta?: any;
  type: string;
  name: string;
  name_zh?: string;
  description?: string;
  description_zh?: string;
  parents: string[];
  children: string[];
  platforms: CodeHostingPlatformData[];
}

export function getLabelData(injectLabelData?: any[]): ParsedLabelItem[] {
  if (!statSync(labelInputPath).isDirectory()) {
    throw new Error(`${labelInputPath} input path is not a directory.`);
  }
  const labelMap = new Map<string, LabelItem>();
  const indexFileName = `${path.sep}index.yml`;
  const labelFileSuffix = '.yml';
  readPath(labelInputPath, '', f => {
    if (!f.endsWith('.yml')) return;
    // convert windows favor path to linux favor path
    const identifier = processLabelIdentifier(`:${(f.endsWith(indexFileName) ? f.slice(0, f.indexOf(indexFileName)) : f.slice(0, f.indexOf(labelFileSuffix)))}`);
    const content = readFileAsObj(path.join(labelInputPath, f));
    labelMap.set(identifier, {
      identifier,
      content,
      platforms: [],
      parents: [],
      children: [],
      parsed: false,
    });
  });
  const data = processLabelItems(labelMap);
  if (injectLabelData) injectLabelData.forEach(l => data.push(l));
  return data;
}

function readPath(p: string, base: string, fileProcessor: (f: string) => void) {
  if (!statSync(p).isDirectory()) {
    fileProcessor(base);
  } else {
    for (const f of readdirSync(p)) {
      readPath(path.join(p, f), path.join(base, f), fileProcessor);
    }
  }
}

function processLabelItems(map: Map<string, LabelItem>): ParsedLabelItem[] {
  const ancestors = new Set<string>();
  for (const item of map.values()) {
    parseItem(item, map, ancestors);
  }
  return Array.from(map.values()).map(item => {
    const ret = {
      identifier: item.identifier,
      meta: item.content.meta,
      type: item.content.type,
      name: item.content.name,
      name_zh: item.content.name_zh,
      description: item.content.description,
      description_zh: item.content.description_zh,
      platforms: item.platforms,
      parents: item.parents,
      children: item.children,
    };
    return ret;
  });
}

function mergePlatforms(...platformsArray: CodeHostingPlatformData[][]) {
  const platforms: CodeHostingPlatformData[] = [];
  platformsArray.forEach(ps => {
    ps.forEach(p => {
      const platform = platforms.find(pp => pp.name === p.name && pp.type === p.type);
      if (!platform) {
        platforms.push(JSON.parse(JSON.stringify(p)));
      } else {
        ['orgs', 'repos', 'users'].forEach(key => {
          if (p[key]) {
            p[key].forEach(i => {
              if (!platform[key].find(ii => ii.id === i.id)) platform[key].push(i);
            });
          }
        });
      }
    });
  });
  return platforms;
}

function parseItem(item: LabelItem, map: Map<string, LabelItem>, ancestors: Set<string>) {
  if (item.parsed) return;
  if (ancestors.has(item.identifier)) {
    throw new Error(`Cyclic label reference: ${[...ancestors, item.identifier].join(' -> ')}`);
  }
  ancestors.add(item.identifier);
  if (item.content.type && !checkKeysAndTypes.labelTypes.has(item.content.type)) {
    throw new Error(`Not supported type ${item.content.type}`)
  }
  for (const key in item.content.data) {
    if (!checkKeysAndTypes.labelKeys.has(key)) {
      throw new Error(`Not supported element=${key}, identifier=${item.identifier}`);
    }
    switch (key) {
      case 'platforms':
        // process platforms first
        const platforms = JSON.parse(JSON.stringify(item.content.data[key]));
        item.platforms = mergePlatforms(item.platforms, platforms);
        ['orgs', 'repos', 'users'].forEach(k => item.platforms.forEach(p => p[k] = p[k] ?? []));
        break;
      case 'labels':
        const labels: string[] = item.content.data[key];
        for (const label of labels) {
          const identifier = label.startsWith(':') ? label : processLabelIdentifier(path.join(item.identifier, label));
          const innerItem = map.get(identifier);
          if (!innerItem) {
            throw new Error(`Can not find nest identifier ${identifier} for ${item.identifier}`);
          }
          parseItem(innerItem, map, ancestors);

          // set parents and children relationships
          innerItem.parents.push(item.identifier);
          item.children.push(innerItem.identifier);
          // merge platforms
          item.platforms = mergePlatforms(item.platforms, innerItem.platforms);
        }
        break;
      default:
        break;
    }
  }
  item.parsed = true;
  ancestors.delete(item.identifier);
}

function processLabelIdentifier(identifier: string): string {
  return identifier.split(path.sep).join(path.posix.sep);
}

export function getPlatformData(typeOrIds: string[], injectLabelData?: any[]): CodeHostingPlatformData[] {
  if (typeOrIds.length === 0) return [];
  const data = getLabelData(injectLabelData);
  if (!data) return [];
  const arr = data.filter(i => typeOrIds.includes(i.type) || typeOrIds.includes(i.identifier));
  return mergePlatforms(...arr.map(item => item.platforms));
}

export interface OptionLabelItem {
  withParamClause: string;
  tableName: string;
  repoWhereClause: string;
  repoWhereClauseFunc: (params: { platformCol?: string, repoCol?: string, orgCol?: string, userCol?: string }) => string;
  userWhereClause: string;
  userWhereClauseFunc: (params: { platformCol?: string, repoCol?: string, orgCol?: string, userCol?: string }) => string;
};

export const LabelUtil = {
  // get a label item by id or type
  get(idOrType: string): OptionLabelItem {
    const tableName = 'label_' + idOrType.replaceAll(':', '_').replaceAll('/', '_').replaceAll('-', '_');
    return {
      tableName,
      withParamClause: `${tableName} AS (SELECT * FROM flatten_labels WHERE id = '${idOrType}' OR type = '${idOrType}')`,
      repoWhereClause: `(
        (events.platform, events.repo_id) IN (SELECT platform, entity_id FROM ${tableName} WHERE entity_type = 'Repo') OR
        (events.platform, events.org_id) IN (SELECT platform, entity_id FROM ${tableName} WHERE entity_type = 'Org')
      )`,
      repoWhereClauseFunc: (params: { platformCol?: string, repoCol?: string, orgCol?: string, userCol?: string }) => {
        const platformCol = params.platformCol ?? 'platform';
        const repoCol = params.repoCol ?? 'repo_id';
        const orgCol = params.orgCol ?? 'org_id';
        return `(
          (${platformCol}, ${repoCol}) IN (SELECT platform, entity_id FROM ${tableName} WHERE entity_type = 'Repo') OR
          (${platformCol}, ${orgCol}) IN (SELECT platform, entity_id FROM ${tableName} WHERE entity_type = 'Org')
        )`;
      },
      userWhereClause: `(
        (events.platform, events.actor_id) IN (SELECT platform, entity_id FROM ${tableName} WHERE entity_type = 'User')
      )`,
      userWhereClauseFunc: (params: { platformCol?: string, repoCol?: string, orgCol?: string, userCol?: string }) => {
        const platformCol = params.platformCol ?? 'platform';
        const userCol = params.userCol ?? 'actor_id';
        return `(
          (${platformCol}, ${userCol}) IN (SELECT platform, entity_id FROM ${tableName} WHERE entity_type = 'User')
        )`;
      },
    };
  },

  // union multiple label items
  union(...labelItems: OptionLabelItem[]): OptionLabelItem {
    return {
      tableName: labelItems.map(l => l.tableName).join('_union_'),
      withParamClause: `${labelItems.map(l => l.withParamClause).join(' , ')}`,
      repoWhereClause: `(${labelItems.map(l => l.repoWhereClause).join(' OR ')})`,
      repoWhereClauseFunc: (params: { platformCol?: string, repoCol?: string, orgCol?: string, userCol?: string }) => {
        return `(${labelItems.map(l => l.repoWhereClauseFunc(params)).join(' OR ')})`;
      },
      userWhereClause: `(${labelItems.map(l => l.userWhereClause).join(' OR ')})`,
      userWhereClauseFunc: (params: { platformCol?: string, repoCol?: string, orgCol?: string, userCol?: string }) => {
        return `(${labelItems.map(l => l.userWhereClauseFunc(params)).join(' OR ')})`;
      },
    };
  },

  // intersect multiple label items
  intersect(...labelItems: OptionLabelItem[]): OptionLabelItem {
    return {
      tableName: labelItems.map(l => l.tableName).join('_intersect_'),
      withParamClause: `${labelItems.map(l => l.withParamClause).join(' , ')}`,
      repoWhereClause: `(${labelItems.map(l => l.repoWhereClause).join(' AND ')})`,
      repoWhereClauseFunc: (params: { platformCol?: string, repoCol?: string, orgCol?: string, userCol?: string }) => {
        return `(${labelItems.map(l => l.repoWhereClauseFunc(params)).join(' AND ')})`;
      },
      userWhereClause: `(${labelItems.map(l => l.userWhereClause).join(' AND ')})`,
      userWhereClauseFunc: (params: { platformCol?: string, repoCol?: string, orgCol?: string, userCol?: string }) => {
        return `(${labelItems.map(l => l.userWhereClauseFunc(params)).join(' AND ')})`;
      },
    };
  },

  // difference between two label items
  difference(item1: OptionLabelItem, item2: OptionLabelItem): OptionLabelItem {
    return {
      tableName: `${item1.tableName}_difference_${item2.tableName}`,
      withParamClause: `${item1.withParamClause} , ${item2.withParamClause}`,
      repoWhereClause: `(${item1.repoWhereClause} AND NOT ${item2.repoWhereClause})`,
      repoWhereClauseFunc: (params: { platformCol?: string, repoCol?: string, orgCol?: string, userCol?: string }) => {
        return `(${item1.repoWhereClauseFunc(params)} AND NOT ${item2.repoWhereClauseFunc(params)})`;
      },
      userWhereClause: `(${item1.userWhereClause} AND NOT ${item2.userWhereClause})`,
      userWhereClauseFunc: (params: { platformCol?: string, repoCol?: string, orgCol?: string, userCol?: string }) => {
        return `(${item1.userWhereClauseFunc(params)} AND NOT ${item2.userWhereClauseFunc(params)})`;
      },
    };
  },

  // not a label item
  not(item: OptionLabelItem): OptionLabelItem {
    return {
      tableName: `not_${item.tableName}`,
      withParamClause: `${item.withParamClause}`,
      repoWhereClause: `(NOT ${item.repoWhereClause})`,
      repoWhereClauseFunc: (params: { platformCol?: string, repoCol?: string, orgCol?: string, userCol?: string }) => {
        return `(NOT ${item.repoWhereClauseFunc(params)})`;
      },
      userWhereClause: `(NOT ${item.userWhereClause})`,
      userWhereClauseFunc: (params: { platformCol?: string, repoCol?: string, orgCol?: string, userCol?: string }) => {
        return `(NOT ${item.userWhereClauseFunc(params)})`;
      },
    };
  },

}
