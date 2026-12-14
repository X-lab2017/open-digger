import { query } from '../db/clickhouse';
import { DeadlineReachedError } from './decisionQuota';

export const RESULT_TABLE = 'issue_info';
export const FAILURE_TABLE = 'issue_analysis_failures';
export type SourceScope = 'label' | 'export_repo';

export interface CandidateConfig {
  candidateBatchSize: number;
  maxIssueFailures: number;
  maxBodyChars: number;
  maxReadmeChars: number;
  maxDescriptionChars: number;
  maxTopics: number;
}

export interface InputIssue {
  id: number;
  platform: string;
  repoId: number;
  repoName: string;
  number: number;
  title: string;
  body: string;
  labels: string[];
  repoDescription: string;
  repoReadme: string;
  repoTopics: string[];
  sourceScope: SourceScope;
}

// Keep the HTTP query parameter small even for batches of 100,000 issues.
const REPO_BATCH_SIZE = 500;
type Repository = [string, string, string, string[]];

export async function loadIssueCandidates(
  scope: SourceScope, config: CandidateConfig, hasRepoInfo: boolean, deadline: number,
): Promise<InputIssue[]> {
  const queryOptions = () => {
    const seconds = Math.floor((deadline - Date.now()) / 1000);
    if (seconds < 1) throw new DeadlineReachedError('Deadline reached while loading Issue candidates.');
    return { clickhouse_settings: { max_execution_time: seconds } };
  };
  const scopeCondition = scope === 'label'
    ? `(platform, issue_id) IN (SELECT platform, id FROM issues_with_label)`
    : `(platform, repo_id) IN (SELECT platform, id FROM export_repo)`;

  const rows = await query<[string, string, string, string, number, string, string, string[]]>(`
    SELECT
      platform,
      issue_id AS id,
      toString(argMax(repo_id, created_at)) AS selected_repo_id,
      argMax(repo_name, created_at) AS repo_name,
      argMax(issue_number, created_at) AS issue_number,
      argMax(issue_title, created_at) AS title,
      substring(argMax(body, created_at), 1, ${config.maxBodyChars}) AS body,
      argMax(\`issue_labels.name\`, created_at) AS labels
    FROM events
    WHERE type = 'IssuesEvent'
      AND action = 'opened'
      AND created_at >= '2020-01-01 00:00:00'
      AND ${scopeCondition}
      AND (platform, issue_id) NOT IN (SELECT platform, id FROM ${RESULT_TABLE})
      AND (platform, issue_id) NOT IN
      (
        SELECT platform, id
        FROM ${FAILURE_TABLE}
        GROUP BY platform, id
        HAVING count() >= ${config.maxIssueFailures}
      )
    GROUP BY platform, issue_id
    LIMIT ${config.candidateBatchSize}`, queryOptions());

  const repositories = new Map<string, Repository>();
  if (hasRepoInfo && rows.length) {
    // Resolve the exact batch once. Repeating a LIMIT subquery could select different issues.
    const idsByPlatform = new Map<string, Set<string>>();
    for (const [platform, , repoId] of rows) {
      if (!idsByPlatform.has(platform)) idsByPlatform.set(platform, new Set());
      idsByPlatform.get(platform)!.add(repoId);
    }
    for (const [platform, ids] of idsByPlatform) {
      const repoIds = [...ids];
      for (let offset = 0; offset < repoIds.length; offset += REPO_BATCH_SIZE) {
        const batch = await query<Repository>(`
          SELECT toString(id),
            argMax(substring(description, 1, ${config.maxDescriptionChars}), updated_at),
            argMax(substring(readme_text, 1, ${config.maxReadmeChars}), updated_at),
            argMax(arraySlice(topics, 1, ${config.maxTopics}), updated_at)
          FROM repo_info
          PREWHERE platform = {platform:String}
            AND id IN (SELECT toUInt64(arrayJoin({repoIds:Array(String)})))
          GROUP BY id
          HAVING argMax(status, updated_at) = 'normal'`, {
          ...queryOptions(),
          query_params: { platform, repoIds: repoIds.slice(offset, offset + REPO_BATCH_SIZE) },
        });
        for (const repo of batch) repositories.set(`${platform}/${repo[0]}`, repo);
      }
    }
  }

  return rows.map(row => {
    const repo = repositories.get(`${row[0]}/${row[2]}`);
    return {
      platform: String(row[0]),
      id: Number(row[1]),
      repoId: Number(row[2]),
      repoName: String(row[3] ?? ''),
      number: Number(row[4]),
      title: String(row[5] ?? ''),
      body: String(row[6] ?? ''),
      labels: Array.isArray(row[7]) ? row[7].map(String) : [],
      repoDescription: repo?.[1] ?? '',
      repoReadme: repo?.[2] ?? '',
      repoTopics: repo?.[3] ?? [],
      sourceScope: scope,
    };
  });
}
