import { Task } from '..';
import getConfig from '../../config';
import { query } from '../../db/clickhouse';
import { githubClient, writeBatch } from '../githubClient';
import { normalizeLocation } from '../../location';
import { getLogger } from '../../utils';

/**
 * This task is used to update github users basic info
 */
const task: Task = {
  cron: '40 * * * *',
  singleInstance: true,
  callback: async () => {

    const logger = getLogger('UpdateGitHubUserTask');
    const config = await getConfig();

    const updateBatchSize = config.task.configs.updateGithubUsers.updateBatchSize;
    const tokens: string[] = config.task.configs.updateGithubUsers.tokens;
    if (!tokens?.length) throw new Error('No GitHub user token configured');
    const clients = tokens.map(token => githubClient(token, 'open-digger-users'));
    let nextClient = 0;

    const queryUserInfo = async (login: string) => {
      const client = clients[nextClient++ % clients.length];
      const result: any = await client.graphql(`query getUser($login: String!){
        user(login: $login) {
          name
          bio
          location
          email
          company
          twitterUsername
          createdAt
          socialAccounts(first: 50) {
            nodes {
              displayName
              provider
            }
          }
        }
      }`, { login });
      if (!result.user) return null;
      const user = result.user;
      user.socialAccounts = user.socialAccounts.nodes;
      return user;
    };

    // create info table
    const createTableQuery = `
    CREATE TABLE IF NOT EXISTS gh_user_info
    (
      \`id\` UInt64,
      \`status\` Enum('normal' = 1, 'not_found' = 2),
      \`updated_at\` DateTime,
      \`location\` String,
      \`company\` String,
      \`bio\` String,
      \`email\` String,
      \`name\` String,
      \`twitter_username\` String,
      \`social_accounts.name\` Array(String),
      \`social_accounts.provider\` Array(LowCardinality(String)),
      \`created_at\` DateTime
    )
    ENGINE = ReplacingMergeTree
    ORDER BY (id, updated_at)
    SETTINGS index_granularity = 8192`;
    await query(createTableQuery);

    // get users
    const now = new Date();
    const date = `${now.getFullYear()}-${(now.getMonth() + 1).toString().padStart(2, '0')}-01 00:00:00`;
    const getUsersList = async (totalCount: number): Promise<any[]> => {
      // try to get export user first, export users need to be updated every month
      let q = `SELECT id, actor_login FROM export_user
      WHERE platform='GitHub' AND id NOT IN (
      SELECT id FROM gh_user_info
      WHERE toYYYYMM(updated_at) = ${now.getFullYear()}${(now.getMonth() + 1).toString().padStart(2, '0')})
      LIMIT ${totalCount}`;
      let usersList = await query(q);
      if (usersList.length > 0) return usersList;

      // then try to get users in priority list, every user should be updated at least once a year
      q = `SELECT actor_id, argMax(actor_login, created_at) FROM events
      WHERE platform='GitHub' AND actor_id IN (SELECT id FROM priority_users) AND actor_id NOT IN (SELECT id FROM gh_user_info WHERE toYear(updated_at) = ${now.getFullYear()})
      GROUP BY actor_id
      LIMIT ${totalCount - 300}`;
      usersList = await query(q);
      if (usersList.length > 0) return usersList;

      // then try to get users who has events, every user should be updated at least once a year
      q = `SELECT actor_id, argMax(actor_login, created_at) FROM global_openrank
      WHERE platform='GitHub' AND actor_id NOT IN (SELECT id FROM gh_user_info WHERE toYear(updated_at) = ${now.getFullYear()})
      GROUP BY actor_id
      LIMIT ${totalCount}`;
      usersList = await query(q);
      if (usersList.length > 0) return usersList;

      // then try to get any user in the log, every user should be updated at least once
      q = `SELECT actor_id, argMax(actor_login, created_at) FROM events
      WHERE platform='GitHub' AND actor_id NOT IN (SELECT id FROM gh_user_info)
      GROUP BY actor_id
      LIMIT ${totalCount - 300}`;
      usersList = await query(q);

      return usersList;
    };

    const usersList = await getUsersList(updateBatchSize);
    if (usersList.length === 0) return;
    logger.info(`Get ${usersList.length} users to update`);

    const items: any[] = [];
    for (const [id, login] of usersList) {
      let user: any;
      try {
        user = await queryUserInfo(login);
      } catch (error: any) {
        if (error.errors?.[0]?.type !== 'NOT_FOUND') {
          await writeBatch('gh_user_info', items);
          throw error;
        }
      }
      const item: any = { id: parseInt(id), updated_at: date };
      if (!user) {
        item.status = 'not_found';
      } else {
        item.status = 'normal';
        item.location = normalizeLocation(user.location);
        item.company = user.company ?? '';
        item.bio = user.bio ?? '';
        item.email = user.email ?? '';
        item.name = user.name ?? '';
        item.twitter_username = user.twitterUsername ?? '';
        item['social_accounts.name'] = (user.socialAccounts ?? []).map(i => i.displayName);
        item['social_accounts.provider'] = (user.socialAccounts ?? []).map(i => i.provider);
        item.created_at = user.createdAt.replace('T', ' ').replace('Z', '');
      }
      items.push(item);
      if (items.length >= 50) await writeBatch('gh_user_info', items);
    }
    await writeBatch('gh_user_info', items);
  }
};

module.exports = task;
