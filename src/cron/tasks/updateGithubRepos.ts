import { Task } from '..';
import getConfig from '../../config';
import { query } from '../../db/clickhouse';
import { githubClient, writeBatch } from '../githubClient';
import { getLogger } from '../../utils';

/**
 * This task is used to update github repos basic info
 */
const task: Task = {
  cron: '10 * * * *',
  singleInstance: true,
  callback: async () => {

    const logger = getLogger('UpdateGitHubRepoTask');

    const config = await getConfig();
    const updateBatchSize = config.task.configs.updateGithubRepos.updateBatchSize;
    const tokens: string[] = config.task.configs.updateGithubRepos.tokens;
    if (!tokens?.length) throw new Error('No GitHub repository token configured');
    const oct = githubClient(tokens[0], 'open-digger-repos');
    const clients = tokens.length === 1 ? [oct] : tokens.slice(1).map(token => githubClient(token, 'open-digger-repos'));
    let nextClient = 0;

    const queryRepoInfo = async (owner: string, name: string): Promise<{ status: 'normal' | 'not_found' | 'error', repo?: any }> => {
      try {
        const client = clients[nextClient++ % clients.length];
        const result: any = await client.graphql(`query getRepo($owner: String!, $name: String!){
            repository(owner: $owner, name: $name) {
              createdAt
              description
              repositoryTopics(first: 50) {
                nodes {
                  topic {
                    name
                  }
                }
              }
              defaultBranchRef {
                name
              }
              homepageUrl
              isFork
              primaryLanguage {
                name
              }
              languages(first: 50, orderBy: {field:SIZE, direction:DESC}) {
                nodes {
                  name
                }
              }
              licenseInfo {
                name
                nickname
                spdxId
              }
            }
          }`, { owner, name });
        if (!result || !result.repository) return { status: 'not_found' };
        const repo = result.repository;
        repo.repositoryTopics = repo.repositoryTopics.nodes;
        repo.languages = repo.languages.nodes;
        // Fetch README separately to avoid failing the entire request
        try {
          const readme = await oct.repos.getReadme({ owner, repo: name });
          if (readme && readme.data && readme.data.content) {
            if (readme.data.encoding === 'base64') {
              repo.readmeText = Buffer.from(readme.data.content, 'base64').toString('utf-8');
            }
          }
        } catch (readmeErr: any) {
          if (readmeErr?.status !== 404) throw readmeErr;
        }
        return { status: 'normal', repo };
      } catch (e: any) {
        // Only mark as not_found when GitHub explicitly returns 404 or repository not resolved
        const msg = e?.message ?? '';
        if (e?.status === 404 || msg.includes('Could not resolve to a Repository')) {
          return { status: 'not_found' };
        }
        logger.error(`Error on fetch ${owner}/${name}, e=${e}`);
        return { status: 'error' };
      }
    };

    // create info table
    const createTableQuery = `
    CREATE TABLE IF NOT EXISTS repo_info
    (
      \`platform\` LowCardinality(String),
      \`id\` UInt64,
      \`status\` Enum('normal' = 1, 'not_found' = 2),
      \`updated_at\` DateTime,
      \`description\` String,
      \`default_branch\` LowCardinality(String),
      \`homepage_url\` String,
      \`isFork\` UInt8,
      \`primary_language\` String,
      \`license\` LowCardinality(String),
      \`languages\` Array(LowCardinality(String)),
      \`license_spdx_id\` LowCardinality(String),
      \`topics\` Array(String),
      \`readme_text\` String,
      \`created_at\` DateTime
    )
    ENGINE = ReplacingMergeTree
    ORDER BY (platform, id, updated_at)
    SETTINGS index_granularity = 8192`;
    await query(createTableQuery);

    // get repos
    const now = new Date();
    const date = `${now.getFullYear()}-${(now.getMonth() + 1).toString().padStart(2, '0')}-01 00:00:00`;
    const getRepossList = async (totalCount: number): Promise<any[]> => {
      let q = `SELECT id, repo_name FROM export_repo
      WHERE platform='GitHub' AND id NOT IN (SELECT id FROM repo_info WHERE updated_at > subtractMonths(now(), 6) OR status = 'not_found')
      LIMIT ${totalCount}`;
      let reposList = await query(q);
      return reposList;
    };

    const reposList = await getRepossList(updateBatchSize);
    if (reposList.length === 0) return;
    logger.info(`Get ${reposList.length} repos to update`);

    const items: any[] = [];
    for (const [id, repoName] of reposList) {
      const [owner, name] = repoName.split('/');
      const result = await queryRepoInfo(owner, name);
      if (result.status === 'error') {
        // Skip repos with transient errors, do not mark as not_found
        logger.warn(`Skipping ${owner}/${name} due to transient error`);
        continue;
      }
      const item: any = { id: parseInt(id), platform: 'GitHub', updated_at: date };
      if (result.status === 'not_found') {
        item.status = 'not_found';
      } else {
        const repo = result.repo;
        item.status = 'normal';
        item.description = repo.description ?? '';
        item.topics = repo.repositoryTopics.map(i => i.topic.name);
        item.default_branch = repo.defaultBranchRef?.name ?? '';
        item.homepage_url = repo.homepageUrl ?? '';
        item.isFork = repo.isFork ? 1 : 0;
        item.primary_language = repo.primaryLanguage?.name ?? '';
        item.languages = repo.languages.map(i => i.name);
        item.license = repo.licenseInfo?.name ?? '';
        item.license_spdx_id = repo.licenseInfo?.spdxId ?? '';
        item.readme_text = repo.readmeText ?? '';
        item.created_at = repo.createdAt.replace('T', ' ').replace('Z', '');
      }
      items.push(item);
      if (items.length >= 25) await writeBatch('repo_info', items);
    }
    await writeBatch('repo_info', items);
  }
};

module.exports = task;
