import { query } from '../../db/clickhouse';
import { basicActivitySqlComponent } from '../../metrics/indices';

// Month keys are ClickHouse toYYYYMM values. IDs and counts are UInt64 strings.
type Series = [number, number][];
export interface Account { pl: string; uid: string }
export interface RankRow { pid: string; m: number; score: number }
export interface ContributorRow extends Account { pid: string; login: string; score: number; d: Series }
export interface VolumeRow { pid: string; m: number; participants: string; items: string }
export interface ActivityRow {
  project_ids: string[];
  m: number;
  pl: string;
  activity: number;
  actors: [string, number][];
}
export interface UserRow extends Account { login: string; d: Series }
export interface UserActivityRow extends Account { vals: Series }

export interface GalaxySource {
  ranks(): Promise<RankRow[]>;
  contrib(): Promise<ContributorRow[]>;
  volume(): Promise<VolumeRow[]>;
  activity(): AsyncIterable<ActivityRow[]>;
  users(keys: Account[]): Promise<UserRow[]>;
  useract(keys: Account[]): Promise<UserActivityRow[]>;
}

const timeFilter = 'e.created_at >= {start:Date} AND e.created_at < {end:Date}';
const eventFilter = "e.type IN ('IssuesEvent','IssueCommentEvent','PullRequestEvent','PullRequestReviewCommentEvent')";
const knownBots = "(SELECT platform, entity_id FROM flatten_labels WHERE id = ':bot' AND entity_type = 'User')";
const activityFields = `e.repo_id, e.org_id, e.actor_id, e.actor_login, e.created_at, e.type, e.action,
  e.issue_id, e.issue_comment_id, e.pull_review_comment_id, e.issue_author_id, e.issue_author_login, e.pull_merged`;

// A repository may match a Project directly, through its organization, or both.
// Keep the set of labels until after aggregation so shared sources can be removed per project pair.
function projectRows(table: 'events' | 'global_openrank' | 'normalized_community_openrank', fields: string, filter: string) {
  const labels = (type: 'Repo' | 'Org') => `
    SELECT platform, entity_id, groupUniqArray(id) AS ids FROM flatten_labels
    WHERE type = 'Project' AND entity_type = '${type}' GROUP BY platform, entity_id`;
  return `
    SELECT toYYYYMM(e.created_at) AS m, e.platform AS pl, ${fields},
      arraySort(arrayDistinct(arrayConcat(r.ids, o.ids))) AS project_ids
    FROM ${table} AS e
    LEFT JOIN (${labels('Repo')}) AS r ON e.platform = r.platform AND e.repo_id = r.entity_id
    LEFT JOIN (${labels('Org')}) AS o ON e.platform = o.platform AND e.org_id = o.entity_id
    WHERE ${timeFilter} AND ${filter}
      AND (e.repo_id IN (SELECT entity_id FROM flatten_labels WHERE type = 'Project' AND entity_type = 'Repo')
        OR e.org_id IN (SELECT entity_id FROM flatten_labels WHERE type = 'Project' AND entity_type = 'Org'))`;
}

const rankSql = `
  SELECT arrayJoin(project_ids) AS pid, m, sum(v) AS score
  FROM (${projectRows('global_openrank', 'e.openrank AS v', "e.type = 'Repo'")})
  GROUP BY pid, m HAVING score > 0 ORDER BY pid, m`;

// Rank only after summing all months, without rounding the sort key.
const contributorSql = `
  SELECT pid, pl, uid, argMax(nm, m) AS login, sum(val) AS score,
    groupArray((m, round(val, 6))) AS d
  FROM (
    SELECT arrayJoin(project_ids) AS pid, pl, uid, m, argMax(userlogin, stamp) AS nm, sum(v) AS val
    FROM (${projectRows('normalized_community_openrank',
      'e.actor_id AS uid, e.actor_login AS userlogin, e.created_at AS stamp, e.openrank AS v',
      `e.actor_id > 0 AND NOT endsWith(e.actor_login, '[bot]') AND (e.platform, e.actor_id) NOT IN ${knownBots}`)})
    GROUP BY pid, pl, uid, m HAVING val > 0
  )
  GROUP BY pid, pl, uid HAVING score > 0
  ORDER BY pid, score DESC, pl, uid LIMIT 20 BY pid`;

const volumeSql = `
  SELECT arrayJoin(project_ids) AS pid, m, uniqExact(pl, actid) AS participants, uniqExact(pl, tid) AS items
  FROM (${projectRows('events', 'e.actor_id AS actid, e.issue_id AS tid', eventFilter)})
  GROUP BY pid, m`;

// Keep the dashboard total inclusive, but compute the projection only from valid human accounts.
const activitySql = `
  SELECT project_ids, m, pl, round(sum(v), 5) AS activity,
    groupArrayIf((uid, round(v, 6)), uid > 0 AND NOT bot AND (pl, uid) NOT IN ${knownBots}) AS actors
  FROM (
    SELECT project_ids, m, pl, actor_id AS uid, sum(activity) AS v, max(endsWith(actor_login, '[bot]')) AS bot
    FROM (
      SELECT project_ids, m, pl, repo_id, org_id, ${basicActivitySqlComponent}
      FROM (${projectRows('events', activityFields, eventFilter)})
      WHERE notEmpty(project_ids)
      GROUP BY project_ids, m, pl, repo_id, org_id, actor_id HAVING activity > 0
    )
    GROUP BY project_ids, m, pl, uid
  )
  GROUP BY project_ids, m, pl`;

const userRankSql = `
  SELECT e.platform AS pl, e.actor_id AS uid, argMax(e.actor_login, e.created_at) AS login,
    groupArray((toYYYYMM(e.created_at), round(e.openrank, 6))) AS d
  FROM global_openrank AS e
  WHERE ${timeFilter} AND e.type = 'User' AND (e.platform, e.actor_id) IN (SELECT * FROM requested)
  GROUP BY pl, uid`;

// A merge event belongs to the PR author. Filter once for candidate events, then for attributed users.
const userActivitySql = `
  SELECT pl, uid, groupArray((m, round(total, 2))) AS vals
  FROM (
    SELECT pl, actor_id AS uid, m, sum(activity) AS total
    FROM (
      SELECT pl, m, repo_id, ${basicActivitySqlComponent}
      FROM (
        SELECT e.platform AS pl, toYYYYMM(e.created_at) AS m, ${activityFields}
        FROM events AS e
        WHERE ${timeFilter} AND ${eventFilter}
          AND ((e.platform, e.actor_id) IN (SELECT * FROM requested)
            OR (e.type = 'PullRequestEvent' AND (e.platform, e.issue_author_id) IN (SELECT * FROM requested)))
      )
      GROUP BY pl, m, repo_id, actor_id HAVING activity > 0
    )
    WHERE (pl, actor_id) IN (SELECT * FROM requested)
    GROUP BY pl, uid, m
  )
  GROUP BY pl, uid`;

function nextMonth(month: string) {
  const [year, m] = month.split('-').map(Number);
  return m === 12 ? `${year + 1}-01` : `${year}-${String(m + 1).padStart(2, '0')}`;
}

function validId(uid: string) {
  return typeof uid === 'string' && /^[1-9]\d{0,19}$/.test(uid)
    && (uid.length < 20 || uid <= '18446744073709551615');
}

function read<T>(sql: string, months: string[], params: Record<string, string> = {}) {
  return query<T>(sql, {
    format: 'JSONEachRow',
    query_params: { start: months[0] + '-01', end: nextMonth(months[months.length - 1]) + '-01', ...params },
    clickhouse_settings: { output_format_json_quote_64bit_integers: 1 },
  });
}

function checkCoverage(months: string[], returned: number[], source: string) {
  const seen = new Set(returned);
  if (seen.size !== months.length || months.some(month => !seen.has(Number(month.replace('-', ''))))) {
    throw new Error(`OpenGalaxy: incomplete or unexpected months in ${source} (${months[0]} to ${months[months.length - 1]})`);
  }
}

// Keep long ID lists in the POST body, not in URL parameters. Only canonical UInt64 literals
// enter SQL. Platforms use bound parameters. Batching bounds query size even for 20-digit IDs.
async function accountRows<T extends UserRow | UserActivityRow>(months: string[], keys: Account[], sql: string) {
  const unique = new Map<string, Account>();
  for (const { pl, uid } of keys) {
    if (typeof pl !== 'string' || !pl || !validId(uid)) throw new Error('OpenGalaxy: invalid account');
    unique.set(`${pl}:${uid}`, { pl, uid });
  }
  const accounts = [...unique.values()];
  const result: T[] = [];
  const batchSize = 8192;
  for (let i = 0; i < accounts.length; i += batchSize) {
    const byPlatform = new Map<string, string[]>();
    for (const { pl, uid } of accounts.slice(i, i + batchSize)) {
      if (!byPlatform.has(pl)) byPlatform.set(pl, []);
      byPlatform.get(pl)!.push(uid);
    }
    const params: Record<string, string> = {};
    const selects = [...byPlatform].map(([pl, ids], j) => {
      params['pl' + j] = pl;
      return `SELECT {pl${j}:String}, arrayJoin(CAST([${ids.join(',')}], 'Array(UInt64)'))`;
    });
    const rows = await read<T>(`WITH requested AS (${selects.join(' UNION ALL ')}) ${sql}`, months, params);
    for (const row of rows) {
      if (!validId(row.uid) || !unique.delete(`${row.pl}:${row.uid}`)) throw new Error('OpenGalaxy: unexpected account');
      result.push(row);
    }
  }
  return result;
}

export function createSource(months: string[]): GalaxySource {
  if (months.length !== 12 || months.some((m, i) => !/^\d{4}-(0[1-9]|1[0-2])$/.test(m)
    || (i > 0 && m !== nextMonth(months[i - 1])))) {
    throw new Error('OpenGalaxy requires 12 consecutive YYYY-MM months');
  }
  const window = months.slice();
  return {
    async ranks() {
      const rows = await read<RankRow>(rankSql, window);
      checkCoverage(window, rows.map(r => r.m), 'global_openrank');
      return rows;
    },
    async contrib() {
      const rows = await read<ContributorRow>(contributorSql, window);
      checkCoverage(window, rows.flatMap(r => r.d.map(([m]) => m)), 'normalized_community_openrank');
      if (rows.some(r => !validId(r.uid))) throw new Error('OpenGalaxy: invalid contributor ID');
      return rows;
    },
    async volume() {
      const rows = await read<VolumeRow>(volumeSql, window);
      checkCoverage(window, rows.map(r => r.m), 'volume');
      return rows;
    },
    async *activity() {
      // Limit peak memory of exact per-actor activity states on both the server and the exporter.
      for (let i = 0; i < window.length; i += 2) {
        const batch = window.slice(i, i + 2);
        const rows = await read<ActivityRow>(activitySql, batch);
        checkCoverage(batch, rows.map(r => r.m), 'activity');
        yield rows;
      }
    },
    users: keys => accountRows<UserRow>(window, keys, userRankSql),
    useract: keys => accountRows<UserActivityRow>(window, keys, userActivitySql),
  };
}
