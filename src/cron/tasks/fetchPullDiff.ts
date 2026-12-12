import { Task } from '..';
import getConfig from '../../config';
import { query } from '../../db/clickhouse';
import { getLogger, runTasks } from '../../utils';
import { githubClient, writeBatch } from '../githubClient';
import { request } from 'https';

/**
 * This task is used to fetch github pull diff info
 */

let githubRound = 0;
let atomgitRound = 0;
let pullDiffTableReady = false;

const pullDiffStatus = "Enum8('normal' = 1, 'not_found' = 2, 'too_large' = 3)";

interface PullDiffResult {
  status: 'normal' | 'not_found' | 'too_large';
  diff: string;
}

const task: Task = {
  cron: '20 * * * *',
  singleInstance: true,
  callback: async () => {

    const logger = getLogger('FetchPullDiffTask');

    const config = await getConfig();
    const settings = config.task.configs.fetchPullDiff;
    const githubTokens: string[] = settings.githubTokens ?? [];
    const atomgitTokens: string[] = settings.atomgitTokens ?? [];
    const clients = githubTokens.map(token => githubClient(token, 'open-digger-diff'));
    const supportedPlatforms: string[] = [];
    if (clients.length) supportedPlatforms.push('GitHub');
    if (atomgitTokens.length) supportedPlatforms.push('AtomGit');
    if (!supportedPlatforms.length) throw new Error('No PR diff tokens configured');

    if (!pullDiffTableReady) {
      await query(`
        CREATE TABLE IF NOT EXISTS pull_diff
        (
          \`id\` UInt64,
          \`platform\` LowCardinality(String),
          \`status\` ${pullDiffStatus},
          \`updated_at\` DateTime,
          \`diff\` String
        )
        ENGINE = ReplacingMergeTree
        ORDER BY (id, platform)
        SETTINGS index_granularity = 8192`);
      const [[statusType]] = await query<string[]>(`
        SELECT type FROM system.columns
        WHERE database = currentDatabase() AND table = 'pull_diff' AND name = 'status'`);
      if (!statusType.includes("'too_large'")) {
        await query(`ALTER TABLE pull_diff MODIFY COLUMN status ${pullDiffStatus}`);
      }
      pullDiffTableReady = true;
    }

    // get pull requests ids
    const getPullRequests = async (totalCount: number): Promise<any[]> => {
      // try to get pull requests ids from label data first
      let q = `SELECT argMax(repo_name, created_at), argMax(platform, created_at) AS p, argMax(issue_number, created_at), argMax(issue_id, created_at)
        FROM events WHERE type='PullRequestEvent' AND platform IN (${supportedPlatforms.map(p => `'${p}'`).join(',')}) AND (issue_id, platform) IN (SELECT id, platform FROM pulls_with_label)
        AND (issue_id, platform) NOT IN (SELECT id, platform FROM pull_diff) GROUP BY platform, issue_id LIMIT ${totalCount} by p`;
      let pullRequests = await query(q);
      if (pullRequests.length > 0) {
        logger.info(`Get ${pullRequests.length} pull requests to update from label data`);
        return pullRequests;
      }
      return [];
    };

    // fetch pr changed files info from AtomGit api
    const fetchAtomGitFiles = (repo: string, number: number): Promise<any> => {
      return new Promise((resolve, reject) => {
        const [owner, repoName] = repo.split('/');
        const atomgitToken = atomgitTokens[atomgitRound++ % atomgitTokens.length];
        const path = `/api/v5/repos/${owner}/${repoName}/pulls/${number}/files.json?access_token=${atomgitToken}`;
        const options = {
          hostname: 'api.atomgit.com',
          port: 443,
          path,
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'opendigger-bot',
          },
        };
        const req = request(options, (res) => {
          let data = '';
          res.on('data', (chunk) => { data += chunk; });
          res.on('end', () => {
            try {
              if (res.statusCode !== 200) {
                reject(new Error(`AtomGit API error: ${res.statusCode} ${res.statusMessage} - ${data}`));
                return;
              }
              resolve(JSON.parse(data));
            } catch (e: any) {
              reject(new Error(`Error parsing AtomGit response: ${e.message} - ${data}`));
            }
          });
        });
        req.on('error', (e) => reject(e));
        req.end();
      });
    };

    // build a unified diff like text from AtomGit files response
    const buildAtomGitDiffText = (data: any): string => {
      if (!data || !Array.isArray(data.diffs)) return '';
      const parts: string[] = [];
      for (const file of data.diffs) {
        const stat = file.statistic ?? {};
        const oldPath = stat.old_path || stat.path || '';
        const newPath = stat.new_path || stat.path || '';
        parts.push(`diff --git a/${oldPath} b/${newPath}`);
        parts.push(`--- a/${oldPath}`);
        parts.push(`+++ b/${newPath}`);
        const lines = file.content?.text;
        if (Array.isArray(lines)) {
          for (const line of lines) {
            const content = line.line_content ?? '';
            const type = line.type;
            // AtomGit api behaviour:
            // - type 'old'  => deleted line, line_content has NO prefix => add '-'
            // - type 'new'  => added line, line_content has NO prefix => add '+'
            // - type 'match' (hunk header) and context lines (no type) already
            //   carry their own leading char (@@ / space), output as-is
            if (type === 'old') {
              parts.push('-' + content);
            } else if (type === 'new') {
              parts.push('+' + content);
            } else {
              parts.push(content);
            }
          }
        }
      }
      return parts.join('\n');
    };

    const getDiff = async (repo: string, platform: string, number: number): Promise<PullDiffResult | undefined> => {
      try {
        let diff: string;
        if (platform === 'GitHub') {
          const ghClient = clients[githubRound++ % clients.length];
          const { data } = await ghClient.rest.pulls.get({
            owner: repo.split('/')[0],
            repo: repo.split('/')[1],
            pull_number: number,
            mediaType: {
              format: 'diff',
            },
          });
          if (typeof data !== 'string') throw new Error('Expected a GitHub diff');
          diff = data;
        } else if (platform === 'AtomGit') {
          diff = buildAtomGitDiffText(await fetchAtomGitFiles(repo, number));
        } else {
          logger.error('Platform not supported.', platform);
          return;
        }
        diff = diff.slice(0, settings.maxDiffSize);
        return { status: diff ? 'normal' : 'not_found', diff };
      } catch (error: any) {
        const status = error?.status;
        if ([404, 410, 451].includes(status)) return { status: 'not_found', diff: '' };
        const errors = error?.response?.data?.errors;
        if (platform === 'GitHub' && status === 406 && Array.isArray(errors) && errors.some(entry =>
          entry?.resource === 'PullRequest' && entry.field === 'diff' && entry.code === 'too_large')) {
          logger.info(`GitHub diff ${repo}#${number} exceeds the API size limit`);
          return { status: 'too_large', diff: '' };
        }
        logger.warn(`Deferred ${platform} diff ${repo}#${number}, status=${status ?? 'request failed'}`);
      }
    };

    const pullRequests = await getPullRequests(config.task.configs.fetchPullDiff.updateBatchSize);
    if (pullRequests.length === 0) {
      logger.info(`No pull requests to update`);
      return;
    }

    const fetchOne = async (pull: any[]) => {
      const [repo, platform, number, id] = pull;
      const result = await getDiff(repo, platform, number);
      if (!result) return null;
      return {
        id: +id,
        platform,
        updated_at: new Date().toISOString().replace('T', ' ').replace('Z', '').split('.')[0],
        ...result,
      };
    };
    for (let offset = 0; offset < pullRequests.length; offset += 50) {
      const tasks = pullRequests.slice(offset, offset + 50).map(pull => () => fetchOne(pull));
      const diffs = await runTasks(tasks, settings.concurrentRequestNumber ?? 2);
      await writeBatch('pull_diff', diffs.filter(Boolean));
    }
  }
};

module.exports = task;
