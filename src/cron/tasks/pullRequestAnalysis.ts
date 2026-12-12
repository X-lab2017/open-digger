import { Task } from '..';
import getConfig from '../../config';
import { insertRecords, query } from '../../db/clickhouse';
import { getLogger } from '../../utils';
import {
  clickhouseDateTime, createDecisionClient, DeadlineReachedError, DecisionAnswer, DecisionConfig, getDecisionQuota,
  positiveInteger, positiveNumber, probability, requireAnswer, resolveDecisionConfig,
  runDecisionWorkers, scoreLevel, validateDecisionConfig,
} from '../decisionModel';

const RESULT_TABLE = 'pull_info';
const FAILURE_TABLE = 'pull_request_analysis_failures';
const CANDIDATE_START = '2025-01-01 00:00:00'; // Same lower bound as pulls_with_label.
const LOOKUP_BATCH_SIZE = 200;

interface PullAnalysisConfig extends DecisionConfig {
  candidateBatchSize: number;
  maxRunSeconds: number;
  insertBatchSize: number;
  maxPullFailures: number;
  maxBodyChars: number;
  maxDiffChars: number;
  hostileThreshold: number;
}

interface PullRequest {
  id: string;
  platform: string;
  repoId: string;
  repoName: string;
  number: string;
  title: string;
  body: string;
  authorLogin: string;
  labels: string[];
  additions: number;
  deletions: number;
  changedFiles: number;
  diff: string;
  diffTruncated: boolean;
  repositoryContext?: { description: string; readme: string; topics: string[] };
}

const resolveTaskConfig = (tasks: any): PullAnalysisConfig => {
  const raw = tasks.pullRequestAnalysis ?? {};
  const hasOwnConnection = raw.apiKey !== undefined || raw.endpoint !== undefined || raw.workspaceId !== undefined;
  // Inherit only the connection, not the Issue model or its request budget.
  const connection = hasOwnConnection ? raw : tasks.issueAnalysis ?? {};
  return {
    ...resolveDecisionConfig({
      ...raw,
      apiKey: connection.apiKey,
      workspaceId: connection.workspaceId,
      endpoint: connection.endpoint,
    }),
    candidateBatchSize: positiveInteger(raw.candidateBatchSize, 5_000, 50_000),
    maxRunSeconds: positiveNumber(raw.maxRunSeconds, 55 * 60, 55 * 60),
    insertBatchSize: positiveInteger(raw.insertBatchSize, 200, 2_000),
    maxPullFailures: positiveInteger(raw.maxPullFailures, 5, 100),
    maxBodyChars: positiveInteger(raw.maxBodyChars, 10_000, 30_000),
    maxDiffChars: positiveInteger(raw.maxDiffChars, 10_000, 30_000),
    hostileThreshold: probability(raw.hostileThreshold ?? 0.5),
  };
};

const decisionColumns = [
  'repo_id Nullable(UInt64)',
  'pull_request_number Nullable(UInt64)',
  'code_quality_score Nullable(Float32)',
  'code_quality_confidence Nullable(Float32)',
  'code_quality_probabilities Nullable(String)',
  'pr_title_and_description_quality_score Nullable(Float32)',
  'pr_title_and_description_quality_confidence Nullable(Float32)',
  'pr_title_and_description_quality_probabilities Nullable(String)',
  'pr_type_confidence Nullable(Float32)',
  'pr_type_probabilities Nullable(String)',
  'value_level_score Nullable(Float32)',
  'value_level_confidence Nullable(Float32)',
  'value_level_probabilities Nullable(String)',
  'primary_language_confidence Nullable(Float32)',
  'primary_language_probabilities Nullable(String)',
  'automatically_generated_confidence Nullable(Float32)',
  'automatically_generated_probabilities Nullable(String)',
  'hostile_or_abuse_probability Nullable(Float32)',
  'diff_truncated Nullable(UInt8)',
  'model LowCardinality(String)',
  'request_id Nullable(String)',
  'input_tokens Nullable(UInt32)',
  'latency_ms Nullable(Float32)',
  "analyzed_at Nullable(DateTime('UTC'))",
];

const prepareTables = async (): Promise<void> => {
  await query(`
    CREATE TABLE IF NOT EXISTS ${RESULT_TABLE}
    (
      id UInt64,
      platform LowCardinality(String),
      code_quality UInt8,
      pr_title_and_description_quality UInt8,
      pr_type LowCardinality(String),
      value_level UInt8,
      primary_language LowCardinality(String),
      is_automatically_generated Enum8('Yes' = 3, 'Uncertain' = 2, 'No' = 1),
      hostile_or_abuse Enum8('Yes' = 2, 'No' = 1),
      reasoning String,
      ${decisionColumns.join(',\n      ')}
    )
    ENGINE = ReplacingMergeTree
    ORDER BY (id, platform)`);

  const columns = await query<[string]>(`
    SELECT name FROM system.columns
    WHERE database = currentDatabase() AND table = '${RESULT_TABLE}'`);
  const existing = new Set(columns.map(([name]) => name));
  const missing = decisionColumns.filter(column => !existing.has(column.split(' ')[0]));
  if (missing.length > 0) {
    await query(`ALTER TABLE ${RESULT_TABLE} ${missing.map(column => `ADD COLUMN IF NOT EXISTS ${column}`).join(', ')}`);
  }

  await query(`
    CREATE TABLE IF NOT EXISTS ${FAILURE_TABLE}
    (
      id UInt64,
      platform LowCardinality(String),
      error String,
      failed_at DateTime('UTC')
    )
    ENGINE = MergeTree
    ORDER BY (platform, id, failed_at)`);
};

const getCandidates = async (config: PullAnalysisConfig, deadline: number): Promise<PullRequest[]> => {
  const queryOptions = () => {
    const seconds = Math.floor((deadline - Date.now()) / 1_000);
    if (seconds < 1) throw new DeadlineReachedError('Deadline reached while loading PR candidates.');
    return { clickhouse_settings: { max_execution_time: seconds } };
  };
  const rows = await query<[
    string, string, string, string, string, string, string, string, string[], number, number, number,
  ]>(`
    WITH pending_diffs AS
    (
      SELECT platform, id
      FROM pull_diff
      WHERE (platform, id) IN (SELECT platform, id FROM pulls_with_label)
        AND (platform, id) NOT IN (SELECT platform, id FROM ${RESULT_TABLE})
        AND (platform, id) NOT IN
        (
          SELECT platform, id FROM ${FAILURE_TABLE}
          GROUP BY platform, id
          HAVING count() >= ${config.maxPullFailures}
        )
      GROUP BY platform, id
      HAVING argMax(status, updated_at) = 'normal'
    )
    SELECT
      platform, toString(issue_id),
      toString(meta.1), meta.2, toString(meta.3), meta.4, meta.5, meta.6, meta.7, meta.8, meta.9, meta.10
    FROM
    (
      SELECT platform, issue_id,
        argMax(tuple(
          repo_id, repo_name, issue_number, issue_title, substringUTF8(body, 1, ${config.maxBodyChars}),
          issue_author_login, \`issue_labels.name\`, pull_additions, pull_deletions, pull_changed_files
        ), created_at) AS meta
      FROM events
      PREWHERE created_at >= '${CANDIDATE_START}'
        AND type = 'PullRequestEvent'
        AND (platform, issue_id) IN (SELECT platform, id FROM pending_diffs)
      WHERE issue_title != '' OR body != ''
      GROUP BY platform, issue_id
      LIMIT ${config.candidateBatchSize}
    )`, queryOptions());

  if (rows.length === 0) return [];
  const [[hasRepoInfo]] = await query<[number]>(`
    SELECT toUInt8(count() > 0) FROM system.tables
    WHERE database = currentDatabase() AND name = 'repo_info'`, queryOptions());
  const key = (platform: string, id: string): string => `${platform}/${id}`;
  const candidates: PullRequest[] = [];

  for (let offset = 0; offset < rows.length; offset += LOOKUP_BATCH_SIZE) {
    const batch = rows.slice(offset, offset + LOOKUP_BATCH_SIZE);
    const pullIds = [...new Set(batch.map(row => row[1]))];
    const repoIds = [...new Set(batch.map(row => row[2]))];
    const [diffs, repositories] = await Promise.all([
      query<[string, string, string, number]>(`
        SELECT platform, toString(id), latest_diff.1, latest_diff.2
        FROM
        (
          SELECT platform, id,
            argMax(tuple(substringUTF8(diff, 1, ${config.maxDiffChars}), lengthUTF8(diff) > ${config.maxDiffChars}), updated_at) AS latest_diff
          FROM pull_diff
          WHERE id IN (SELECT toUInt64(arrayJoin({pullIds:Array(String)})))
          GROUP BY platform, id
          HAVING argMax(status, updated_at) = 'normal'
        )`, { ...queryOptions(), query_params: { pullIds } }),
      hasRepoInfo ? query<[string, string, string, string, string[]]>(`
        SELECT platform, toString(id),
          argMax(substringUTF8(description, 1, 1000), updated_at),
          argMax(substringUTF8(readme_text, 1, 2000), updated_at),
          argMax(arraySlice(topics, 1, 30), updated_at)
        FROM repo_info
        WHERE id IN (SELECT toUInt64(arrayJoin({repoIds:Array(String)})))
          AND platform IN {platforms:Array(String)}
        GROUP BY platform, id
        HAVING argMax(status, updated_at) = 'normal'
      `, {
        ...queryOptions(), query_params: { repoIds, platforms: [...new Set(batch.map(row => row[0]))] },
      }) : [],
    ]);
    const diffByPull = new Map(diffs.map(row => [key(row[0], row[1]), row]));
    const contextByRepo = new Map(repositories.map(([platform, id, description, readme, topics]) =>
      [key(platform, id), { description, readme, topics }] as const));

    for (const [platform, id, repoId, repoName, number, title, body, authorLogin, labels, additions, deletions, changedFiles] of batch) {
      const diff = diffByPull.get(key(platform, id));
      if (!diff?.[2]) continue;
      candidates.push({
        id, platform, repoId, repoName, number, title, body, authorLogin, labels, additions, deletions, changedFiles,
        diff: diff[2],
        diffTruncated: Boolean(diff[3]),
        repositoryContext: contextByRepo.get(key(platform, repoId)),
      });
    }
  }
  return candidates;
};

const PR_TYPES: Record<string, string> = {
  feature: 'Feature', refactor: 'Refactor', docs: 'Docs', fix: 'Fix', chore: 'Chore', test: 'Test', other: 'Other',
};

const AUTOMATION: Record<string, string> = { yes: 'Yes', uncertain: 'Uncertain', no: 'No' };

const LANGUAGES: Record<string, string> = {
  bash: 'Shell', c: 'C', cpp: 'C++', csharp: 'C#', css: 'CSS', dart: 'Dart', go: 'Go', html: 'HTML',
  java: 'Java', javascript: 'JavaScript', json: 'JSON', kotlin: 'Kotlin', lua: 'Lua', markdown: 'Markdown',
  php: 'PHP', python: 'Python', ruby: 'Ruby', rust: 'Rust', scala: 'Scala', sql: 'SQL', swift: 'Swift',
  typescript: 'TypeScript', vue: 'Vue', xml: 'XML', yaml: 'YAML', other: 'Other', unknown: 'Unknown',
};

const questions = {
  code_quality: {
    type: 'score',
    instructions: 'Rate the maintainability of the code changes visible in the diff. For a truncated diff, assess the visible changes. Use the lowest level when there is no substantive code.',
    criteria: [
      'Very Poor: no substantive code, or the code is extremely difficult to understand or maintain.',
      'Poor: confusing logic, significant duplication, or inconsistent names and style.',
      'Fair: understandable overall with material issues in clarity, complexity, or style.',
      'Good: clear and maintainable with minor issues.',
      'Excellent: exceptionally clear, focused, and consistent with good engineering practice.',
    ],
  },
  pr_title_and_description_quality: {
    type: 'score',
    instructions: 'Rate how well the title and description explain the actual change shown by the diff. Use the lowest level if either is missing.',
    criteria: [
      'Very Poor: missing title or description, or no useful information.',
      'Poor: misleading or mostly placeholder text.',
      'Fair: broadly understandable but vague or missing important context.',
      'Good: explains what changed and why, with minor gaps in impact or validation.',
      'Excellent: precise summary and clear context, changes, impact, and validation where applicable.',
    ],
  },
  pr_type: {
    type: 'choice',
    instructions: 'Choose the primary purpose established by the title, description, and diff. Use labels as supporting evidence.',
    criteria: {
      feature: 'Adds or expands a user-facing capability.',
      refactor: 'Improves internal structure while preserving behavior.',
      docs: 'Primarily changes documentation, examples, or explanatory content.',
      fix: 'Corrects a defect, regression, or unintended behavior.',
      chore: 'Routine maintenance, tooling, dependency, configuration, or release work.',
      test: 'Primarily adds, improves, or repairs tests.',
      other: 'The primary purpose is unclear or does not match the other categories.',
    },
  },
  value_level: {
    type: 'score',
    instructions: 'Rate the contribution to the repository using the demonstrated impact, quality of the changes, and evidence in the PR. Do not assume that a large change, a known author, or a popular project makes the contribution valuable.',
    criteria: [
      'Very Low: no meaningful benefit, changes unrelated to the project, or visibly harmful changes.',
      'Low: small corrections or narrow maintenance with limited impact.',
      'Medium: useful minor fix, refactor, dependency update, or incremental enhancement.',
      'High: meaningful feature, important fix, or substantial improvement with credible support.',
      'Very High: material improvement to a core capability, stability, or important user outcome with strong evidence.',
    ],
  },
  primary_language: {
    type: 'choice',
    instructions: 'Choose the dominant language or file format of the substantive diff, using file paths as evidence. Prefer the changed content over incidental generated files. Choose other for an identifiable unlisted language and unknown when there is insufficient evidence.',
    criteria: LANGUAGES,
  },
  automatically_generated: {
    type: 'choice',
    instructions: 'Was this PR automatically generated by a bot or scheduled automation? Consider the author login, text, and diff. The presence of AI-assisted edits alone is insufficient.',
    criteria: {
      yes: 'Clear evidence of a generated PR, such as a dependency update bot or automated regeneration.',
      uncertain: 'Automation is plausible but evidence is inconclusive.',
      no: 'The PR appears to have been authored and submitted normally by a person.',
    },
  },
  hostile_or_abuse: {
    type: 'noul',
    instructions: 'Assess whether the PR contains abusive or malicious content. A legitimate security fix, good-faith technical disagreement, or expression of frustration is not abusive.',
    criteria: {
      true: 'Targeted harassment, hate, spam, unrelated advertising, or a deliberately harmful change.',
      false: 'A legitimate project contribution, even if strongly worded or security-related.',
    },
  },
};

const choiceValue = (answer: DecisionAnswer, values: Record<string, string>, question: string): string => {
  const choice = answer.choice!;
  if (!Object.prototype.hasOwnProperty.call(values, choice)) {
    throw new Error(`Decision response contains an unknown choice for ${question}.`);
  }
  return values[choice];
};

const confidence = (answer: DecisionAnswer): number | null =>
  Number.isFinite(answer.confidence) ? probability(answer.confidence) : null;

const expectedScore = (answer: DecisionAnswer): number | null =>
  Number.isFinite(answer.score) ? answer.score! : null;

const probabilities = (answer: DecisionAnswer): string | null =>
  answer.probabilities ? JSON.stringify(answer.probabilities) : null;

const analyzePullRequest = (
  pull: PullRequest,
  config: PullAnalysisConfig,
  deadline: number,
  decide: ReturnType<typeof createDecisionClient>,
) => decide({
  model: config.model,
  state: {
    repository: { platform: pull.platform, name: pull.repoName, ...pull.repositoryContext },
    pull_request: {
      number: pull.number,
      title: pull.title,
      body: pull.body,
      author_login: pull.authorLogin,
      labels: pull.labels,
      additions: pull.additions,
      deletions: pull.deletions,
      changed_files: pull.changedFiles,
      diff: pull.diff,
      diff_truncated: pull.diffTruncated,
    },
  },
  questions,
}, deadline, response => {
  const code = requireAnswer(response, 'code_quality', 'score');
  const description = requireAnswer(response, 'pr_title_and_description_quality', 'score');
  const type = requireAnswer(response, 'pr_type', 'choice');
  const value = requireAnswer(response, 'value_level', 'score');
  const language = requireAnswer(response, 'primary_language', 'choice');
  const automatic = requireAnswer(response, 'automatically_generated', 'choice');
  const abusive = probability(requireAnswer(response, 'hostile_or_abuse', 'noul').noul);

  return {
    id: pull.id,
    platform: pull.platform,
    repo_id: pull.repoId,
    pull_request_number: pull.number,
    // System One levels are zero-based; the existing consumer columns are one-based.
    code_quality: scoreLevel(code, 5) + 1,
    code_quality_score: expectedScore(code),
    code_quality_confidence: confidence(code),
    code_quality_probabilities: probabilities(code),
    pr_title_and_description_quality: scoreLevel(description, 5) + 1,
    pr_title_and_description_quality_score: expectedScore(description),
    pr_title_and_description_quality_confidence: confidence(description),
    pr_title_and_description_quality_probabilities: probabilities(description),
    pr_type: choiceValue(type, PR_TYPES, 'pr_type'),
    pr_type_confidence: confidence(type),
    pr_type_probabilities: probabilities(type),
    value_level: scoreLevel(value, 5) + 1,
    value_level_score: expectedScore(value),
    value_level_confidence: confidence(value),
    value_level_probabilities: probabilities(value),
    primary_language: choiceValue(language, LANGUAGES, 'primary_language'),
    primary_language_confidence: confidence(language),
    primary_language_probabilities: probabilities(language),
    is_automatically_generated: choiceValue(automatic, AUTOMATION, 'automatically_generated'),
    automatically_generated_confidence: confidence(automatic),
    automatically_generated_probabilities: probabilities(automatic),
    hostile_or_abuse: abusive >= config.hostileThreshold ? 'Yes' : 'No',
    hostile_or_abuse_probability: abusive,
    diff_truncated: Number(pull.diffTruncated),
    model: response.model || config.model,
    request_id: response.request_id ?? null,
    input_tokens: response.usage?.input_tokens ?? null,
    latency_ms: response.latency_ms ?? null,
  };
});

const task: Task = {
  cron: '55 * * * *',
  singleInstance: true,
  callback: async () => {
    const logger = getLogger('PullRequestAnalysisTask');
    const startedAt = Date.now();
    const appConfig = await getConfig();
    const config = resolveTaskConfig(appConfig.task.configs);
    const quota = getDecisionQuota(appConfig.task.configs);
    const deadline = startedAt + config.maxRunSeconds * 1_000;
    const endpoint = validateDecisionConfig(config, 'task.configs.pullRequestAnalysis');
    const decide = createDecisionClient(config, endpoint, quota, 'pullRequest');

    await prepareTables();
    let candidates: PullRequest[];
    try {
      candidates = await getCandidates(config, deadline);
    } catch (error) {
      if (!(error instanceof DeadlineReachedError)) throw error;
      logger.warn(error.message);
      return;
    }
    if (candidates.length === 0) {
      logger.info('No pending PR analysis candidates found.');
      return;
    }

    logger.info(`Loaded ${candidates.length} PR candidates; model=${config.model}, sharedConcurrency=${quota.concurrency}.`);
    const summary = await runDecisionWorkers({
      candidates,
      concurrency: quota.concurrency,
      insertBatchSize: config.insertBatchSize,
      deadline,
      logger,
      analyze: pull => analyzePullRequest(pull, config, deadline, decide),
      saveResults: results => {
        const analyzed_at = clickhouseDateTime();
        return insertRecords(results.map(result => ({ ...result, analyzed_at })), RESULT_TABLE);
      },
      saveFailures: failures => {
        const failed_at = clickhouseDateTime();
        return insertRecords(failures.map(({ candidate, error }) => ({
          id: candidate.id,
          platform: candidate.platform,
          error: error.slice(0, 4_000),
          failed_at,
        })), FAILURE_TABLE);
      },
    });
    const elapsedSeconds = Math.round((Date.now() - startedAt) / 1_000);
    logger.info(`PR analysis round finished: completed=${summary.completed}, failed=${summary.failed}, queued=${candidates.length}, deadlineReached=${summary.deadlineReached}, elapsedSeconds=${elapsedSeconds}.`);
  },
};

module.exports = task;
