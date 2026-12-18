// @ts-nocheck
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { Task } from '..';
import { query, queryStream } from '../../db/clickhouse';
import { forEveryMonthByConfig, forEveryQuarterByConfig, forEveryYearByConfig, projectRepoMatches } from '../../metrics/basic';
import {
  chaossActiveDatesAndTimes, chaossBusFactor, chaossChangeRequestReviews, chaossChangeRequests, chaossChangeRequestsAccepted,
  chaossCodeChangeLines, chaossContributors, chaossInactiveContributors, chaossIssuesAndChangeRequestActive, chaossIssuesClosed, chaossIssuesNew,
  chaossNewContributors, chaossTechnicalFork
} from '../../metrics/chaoss';
import { contributorEmailSuffixes, repoIssueComments, repoParticipants, repoStars } from '../../metrics/metrics';
import { getRepoActivity, getRepoOpenrank, getAttention, getRepoCommunityOpenrank, getUserTalent, processCodeQuality, getUserActivity, getUserOpenrank } from '../../metrics/indices';
import { getLogger } from '../../utils';
import getConfig from '../../config';
import { EOL } from 'os';
import { LabelUtil } from '../../labelDataUtils';
import { buildLabelChildren, LabelRow, MonthlyOpenrank } from '../labelChildren';

const task: Task = {
  cron: '0 0 5 * *',
  singleInstance: true,
  callback: async (_date, args = []) => {
    if (args.length && (args.length !== 1 || args[0] !== '--labels-only')) {
      throw new Error('Usage: npm run cron -- monthlyExport [--labels-only]');
    }
    const labelsOnly = args[0] === '--labels-only';

    const config = await getConfig();
    const logger = getLogger('MonthlyExportTask');

    const exportRepoTableName = 'export_repo';
    const exportUserTableName = 'export_user';

    const date = new Date();
    date.setDate(0); // Last day of the previous month, including runs on the 29th–31st.
    const startYear = 2015, startMonth = 1, endYear = date.getFullYear(), endMonth = date.getMonth() + 1;
    const openrankMonth = endYear + '-' + String(endMonth).padStart(2, '0');
    const projectOpenrank = new Map<string, MonthlyOpenrank>();
    const exportBasePath = labelsOnly
      ? process.env.LABEL_EXPORT_PATH || config.export.path || join('local_files', 'label-export')
      : config.export.path;
    const labels = [
      'Project', 'Company', 'University-0', 'Institution-0', 'Foundation', 'Agency-0', 'Tech-0', 'Division-0'
    ];

    const exportMetrics = async () => {
      const getPartition = async (type: 'User' | 'Repo', parts: number = 100): Promise<Array<{ min: number, max: number }>> => {
        const quantileArr: number[] = [];
        const step = 1 / parts;
        for (let i = step; i < 1; i += step) {
          quantileArr.push(i);
        }
        const partitions: any[] = [];
        const sql = `SELECT [${quantileArr.map(i => `ROUND(quantile(${i})(id))`).join(',')}] AS quantiles FROM ${type === 'Repo' ? exportRepoTableName : exportUserTableName}`;
        await queryStream(sql, row => {
          const quantiles: number[] = row.quantiles;
          for (let i = 0; i < quantiles.length; i++) {
            partitions.push({ min: i === 0 ? 1 : quantiles[i - 1], max: quantiles[i] - 1 });
          }
          partitions.push({ min: quantiles[quantiles.length - 1], max: Number.MAX_SAFE_INTEGER });
        }, { format: 'JSONEachRow' });
        return partitions;
      }

      const processMetric = async (func: (option: any) => Promise<any>, option: any, fields: Field | Field[], agg: boolean = false) => {
        const exportDir = new Map<string, string>();
        const exportData = new Map<string, any>();
        const iterFuncMap = new Map<string, any>([
          ['month', forEveryMonthByConfig],
          ['quarter', forEveryQuarterByConfig],
          ['year', forEveryYearByConfig],
        ]);
        try {
          for (const type of ['month', 'quarter', 'year']) {
            option.groupTimeRange = type;
            const result: any[] = await func(option);
            for (const row of result) {
              const name: string = row.name;
              const platform: string = row.platform;
              const path = option.type === 'label' ? join(exportBasePath, row.id.substring(1)) : join(exportBasePath, platform.toLowerCase(), name);
              exportDir.set(path, row.id);
              if (!Array.isArray(fields)) fields = [fields];
              const aggExportPath = option.type === 'label' ? join(exportBasePath, row.id.substring(1), fields[0].targetKey + '.json') : join(exportBasePath, platform.toLowerCase(), name, fields[0].targetKey + '.json');
              const aggContent: any = exportData.get(aggExportPath) ?? {};
              for (let field of fields) {
                const dataArr = row[field.sourceKey];
                if (!dataArr) {
                  if (labelsOnly) throw new Error(`Missing field ${field.sourceKey} in ${func.name}`);
                  logger.error(`Can not find field ${field}`);
                  continue;
                }
                const exportPath = option.type === 'label' ? join(exportBasePath, row.id.substring(1), field.targetKey + '.json') : join(exportBasePath, platform.toLowerCase(), name, field.targetKey + '.json');
                let content: any = exportData.get(exportPath) ?? {};
                if (agg) {
                  content = aggContent[field.sourceKey] ?? {};
                }
                let index = 0;
                await iterFuncMap.get(type)(option, async (y, m) => {
                  if (dataArr.length <= index) return;
                  let key: string = '';
                  if (type === 'month') {
                    key = `${y}-${m.toString().padStart(2, '0')}`;
                  } else if (type === 'quarter') {
                    key = `${y}Q${m}`;
                  } else if (type === 'year') {
                    key = `${y}`;
                  }
                  const ele = field.parser(dataArr[index++]);
                  if (!field.isDefaultValue(ele)) content[key] = ele;
                });
                // Reuse the same monthly value published in the project's openrank.json.
                if (type === 'month' && option.groupBy === 'Project' && field.targetKey === 'openrank') {
                  const value = content[openrankMonth];
                  if (Number.isFinite(value)) projectOpenrank.set(row.id, { month: openrankMonth, value });
                }
                if (!field.disableDataLoss && option.groupTimeRange === 'month' && content['2021-10']) {
                  // reason: GHArchive had a data service failure about 2 weeks in 2021.10
                  // https://github.com/igrigorik/gharchive.org/issues/261
                  // handle data loss in 2021.10 only when generate data by month
                  content['2021-10-raw'] = content['2021-10'];
                  const arr = ['2021-08', '2021-09', '2021-11', '2021-12'].map(m => content[m]);
                  // use 2021-08 to 2021-12 data to estimate data for 2021-10
                  if (!arr[3]) arr[3] = 0; if (!arr[2]) arr[2] = 0;
                  if (!arr[0]) arr[0] = arr[3]; if (!arr[1]) arr[1] = arr[2];
                  // use integer form since many statistical metrics requires integer form.
                  content['2021-10'] = Math.round([0.15, 0.35, 0.35, 0.15]
                    .map((f, i) => f * arr[i]).reduce((p, c) => p + c));
                }
                if (!agg) {
                  exportData.set(exportPath, content);
                } else {
                  aggContent[field.sourceKey] = content;
                }
              }
              if (agg) {
                exportData.set(aggExportPath, aggContent);
              }
            }
          }
        } catch (e) {
          logger.error(`Error on processing metric: ${func.name}, e=${e}`);
          if (labelsOnly) throw e;
        }

        for (const [path, id] of exportDir.entries()) {
          if (!existsSync(path)) {
            mkdirSync(path, { recursive: true });
          }
          if (!labelsOnly && ['getRepoActivity', 'getUserActivity', 'repoStars'].includes(func.name)) {
            // write meta data in activity calculation
            updateMetaData(join(path, 'meta.json'), {
              updatedAt: new Date().getTime(),
              type: option.type ?? undefined,
              id: String(id).startsWith(':') ? id : parseInt(id),
            }, true);
          }
        }

        for (const [path, content] of exportData.entries()) {
          writeFileSync(path, JSON.stringify(content));
        }
      };

      const option: any = { startYear, startMonth, endYear, endMonth, limit: -1 };
      interface Field {
        sourceKey: string;
        targetKey: string;
        isDefaultValue: (i: any) => boolean;
        disableDataLoss: boolean;
        parser: (i: any) => any;
      };
      const getField = (sourceKey: string, options?: Partial<Field>): Field => {
        return {
          sourceKey,
          targetKey: options?.targetKey ?? sourceKey,
          isDefaultValue: options?.isDefaultValue ?? (i => i === 0),
          disableDataLoss: options?.disableDataLoss ?? false,
          parser: options?.parser ?? parseFloat,
        }
      };
      const arrayFieldOption: Partial<Field> = {
        isDefaultValue: i => Array.isArray(i) && i.length === 0,
        disableDataLoss: true,
        parser: i => i,
      };

      const exportRepoMetrics = async () => {
        logger.info('Start to process repo export task.');
        const repoPartitions = await getPartition('Repo');
        for (let i = 0; i < repoPartitions.length; i++) {
          const { min, max } = repoPartitions[i];
          option.whereClause = `repo_id BETWEEN ${min} AND ${max} AND
          (platform, repo_id) IN (SELECT platform, id FROM ${exportRepoTableName}) AND
          (platform, repo_id) NOT IN (SELECT platform, id FROM repo_info GROUP BY platform, id HAVING argMax(status, created_at) = 'not_found')`;
          option.type = 'repo';
          // [X-lab index] repo activity
          await processMetric(getRepoActivity, { ...option, options: { developerDetail: true } },
            [getField('activity'), getField('details', { targetKey: 'activity_details', ...arrayFieldOption, parser: arr => arr.length <= 100 ? arr : arr.filter(i => i[1] >= 2) })]);
          // [X-lab index] repo openrank
          await processMetric(getRepoOpenrank, option, getField('openrank'));
          // [X-lab index] repo attention
          await processMetric(getAttention, option, getField('attention'));
          // [CHAOSS metric] repo technical fork
          await processMetric(chaossTechnicalFork, option, getField('count', { targetKey: 'technical_fork' }));
          // [X-lab metric] repo stars
          await processMetric(repoStars, option, getField('count', { targetKey: 'stars' }));
          // [CHAOSS metric] repo issues new
          await processMetric(chaossIssuesNew, option, getField('count', { targetKey: 'issues_new' }));
          // [CHAOSS metric] repo issues closed
          await processMetric(chaossIssuesClosed, option, getField('count', { targetKey: 'issues_closed' }));
          // [CHAOSS metric] repo code changes lines
          await processMetric(chaossCodeChangeLines, { ...option, options: { by: 'add' } }, getField('lines',
            { targetKey: 'code_change_lines_add', disableDataLoss: true, }));
          await processMetric(chaossCodeChangeLines, { ...option, options: { by: 'remove' } }, getField('lines',
            { targetKey: 'code_change_lines_remove', disableDataLoss: true, }));
          await processMetric(chaossCodeChangeLines, { ...option, options: { by: 'sum' } }, getField('lines',
            { targetKey: 'code_change_lines_sum', disableDataLoss: true, }));
          // [CHAOSS metric] repo change requests
          await processMetric(chaossChangeRequests, option, getField('count', { targetKey: 'change_requests' }));
          // [CHAOSS metric] repo change requests accepted
          await processMetric(chaossChangeRequestsAccepted, option, getField('count', { targetKey: 'change_requests_accepted' }));
          // [X-lab metric] repo issue comments
          await processMetric(repoIssueComments, option, getField('count', { targetKey: 'issue_comments' }));
          // [CHAOSS metric] repo chagne request reviews
          await processMetric(chaossChangeRequestReviews, option, getField('count', { targetKey: 'change_requests_reviews' }));
          // [X-lab metric] repo participants
          await processMetric(repoParticipants, option, getField('count', { targetKey: 'participants' }));
          // [CHAOSS] bus factor
          await processMetric(chaossBusFactor, option, [getField('bus_factor'), getField('detail',
            { targetKey: 'bus_factor_detail', ...arrayFieldOption })]);
          // [CHAOSS] issues active
          await processMetric(chaossIssuesAndChangeRequestActive, option, getField('count', { targetKey: 'issues_and_change_request_active' }));
          // [CHAOSS] contributors
          await processMetric(chaossContributors, option, [getField('count', { targetKey: 'contributors' }), getField('detail', { targetKey: 'contributors_detail', ...arrayFieldOption })]);
          // [CHAOSS] new contributors
          await processMetric(chaossNewContributors, option, [getField('new_contributors'), getField('detail', { targetKey: 'new_contributors_detail', ...arrayFieldOption })]);
          // [CHAOSS] inactive contributors
          await processMetric(chaossInactiveContributors, option, getField('inactive_contributors'));
          // [CHAOSS] active dates and times
          await processMetric(c => chaossActiveDatesAndTimes(c, 'repo'), { ...option, options: { normalize: 10 } },
            getField('count', { targetKey: 'active_dates_and_times', ...arrayFieldOption }));
          // [X-lab] contributor email suffixes
          await processMetric(contributorEmailSuffixes, option, getField('suffixes', { targetKey: 'contributor_email_suffixes', ...arrayFieldOption }));
          // [X-lab] Community OpenRank
          await processMetric(getRepoCommunityOpenrank, { ...option, options: { limit: 100 } }, getField('details', { targetKey: 'community_openrank_details', ...arrayFieldOption }));
          logger.info(`Process repo for round ${i} done.`);
        }
        logger.info('Process repo export task done.');
      };

      const exportUserMetrics = async () => {
        logger.info('Start to process user export task.');
        const userPartitions = await getPartition('User');
        for (let i = 0; i < userPartitions.length; i++) {
          const { min, max } = userPartitions[i];
          option.whereClause = `actor_id BETWEEN ${min} AND ${max} AND
          actor_id IN (SELECT id FROM ${exportUserTableName}) AND
          (platform, actor_id) NOT IN (SELECT 'GitHub', id FROM gh_user_info GROUP BY id HAVING argMax(status, created_at) = 'not_found')`;
          option.type = 'user';
          // user activity
          await processMetric(getUserActivity, { ...option, options: { repoDetail: false } },
            [...['activity', 'open_issue', 'issue_comment', 'open_pull', 'merged_pull', 'review_comment'].map(f => getField(f))]);
          // user openrank
          await processMetric(getUserOpenrank, option, getField('openrank'));
          // user talent
          const talentData = await getUserTalent({
            ...option,
            startYear, startMonth, endYear, endMonth,
            whereClause: option.whereClause,
          });
          for (const user of talentData) {
            if (!user.platform || !user.name) continue;
            const userDir = join(exportBasePath, user.platform.toLowerCase(), user.name);
            if (!existsSync(userDir)) mkdirSync(userDir, { recursive: true });
            const talentFilePath = join(userDir, 'talent.json');
            writeFileSync(talentFilePath, JSON.stringify(user.years));
          }
          logger.info(`Process user for round ${i} done.`);
        }
        logger.info('Process user export task done.');
      };

      const exportLabelMetrics = async () => {
        logger.info('Start to export label metrics.');
        const option: any = { startYear, startMonth, endYear, endMonth, limit: -1, type: 'label' };
        for (const label of labels) {
          option.repoLabel = LabelUtil.get(label);
          option.groupBy = label;
          await processMetric(getRepoOpenrank, option, getField('openrank'));
          await processMetric(getRepoActivity, { ...option, options: { developerDetail: true } },
            [getField('activity'), getField('details', { targetKey: 'activity_details', ...arrayFieldOption, parser: arr => arr.length <= 100 ? arr : arr.filter(i => i[1] >= 2) })]);
          await processMetric(repoParticipants, option, getField('count', { targetKey: 'participants' }));
          await processMetric(chaossIssuesNew, option, getField('count', { targetKey: 'issues_new' }));
          await processMetric(chaossIssuesClosed, option, getField('count', { targetKey: 'issues_closed' }));
          await processMetric(chaossIssuesAndChangeRequestActive, option, getField('count', { targetKey: 'issues_and_change_request_active' }));
          await processMetric(chaossChangeRequests, option, getField('count', { targetKey: 'change_requests' }));
          await processMetric(chaossChangeRequestsAccepted, option, getField('count', { targetKey: 'change_requests_accepted' }));
          await processMetric(repoIssueComments, option, getField('count', { targetKey: 'issue_comments' }));
          await processMetric(chaossChangeRequestReviews, option, getField('count', { targetKey: 'change_requests_reviews' }));
          await processMetric(chaossContributors, option, [getField('count', { targetKey: 'contributors' }), getField('detail', { targetKey: 'contributors_detail', ...arrayFieldOption })]);
          await processMetric(repoStars, option, getField('count', { targetKey: 'stars' }));
          await processMetric(getRepoCommunityOpenrank, { ...option, options: { limit: 100 } }, getField('details', { targetKey: 'community_openrank_details', ...arrayFieldOption }));
        }
        logger.info('Export label metrics done.');
      };

      if (!labelsOnly) {
        await exportRepoMetrics();
        await exportUserMetrics();
      }
      await exportLabelMetrics();
    };

    const updateMetaData = (path: string, data: any, write: boolean = false) => {
      try {
        let outputData = data;
        if (!write && !existsSync(path)) return;
        let originalData = {};
        if (existsSync(path)) {
          originalData = JSON.parse(readFileSync(path).toString());
        }
        outputData = {
          ...originalData,
          ...data,
        };
        writeFileSync(path, JSON.stringify(outputData));
      } catch (e: any) {
        logger.error(`Exception on updating meta data, path=${path}, data=${data}, e=${e.message}`);
        if (labelsOnly) throw e;
      }
    };

    // export meta data for labels
    const exportLabelMeta = async () => {
      logger.info('Start to export label meta.');

      // Include intermediate labels such as Tech-1 and Tech-2 in the tree,
      // without adding them to the costly monthly time-series queries.
      const rows = new Map<string, LabelRow>();
      const owners = new Map<string, string>();
      // Other label metadata can contain internal aggregation controls.
      const labelDataSql = `SELECT id, name, name_zh, description, description_zh, type, children,
        JSONExtractRaw(data, 'cryptography') FROM labels`;
      let labelCount = 0;
      await queryStream(labelDataSql, row => {
        const [id, name, name_zh, description, description_zh, type, children, crypto] = row;
        const meta = crypto ? { cryptography: JSON.parse(crypto) } : undefined;
        rows.set(id, { id, name, name_zh, description, description_zh, type, children, meta });
        if (!labels.includes(type)) return;
        labelCount++;
        const dir = join(exportBasePath, id.substring(1));
        mkdirSync(dir, { recursive: true });
        updateMetaData(join(dir, 'meta.json'), {
          type: 'label', updatedAt: Date.now(), labels: [], repos: [], contributions: [],
          id, name, name_zh, description, description_zh, label_type: type, meta,
        }, true);
      });

      if (labelsOnly && !labelCount) throw new Error('No label metadata returned');

      const parentLablSql = `SELECT id, groupArray([parent_id,parent_name, parent_name_zh, parent_type])
  FROM label_hierarchy WHERE type IN (${labels.map(label => `'${label}'`).join(',')})
  AND parent_type IN (${[...labels, 'Division-0'].map(label => `'${label}'`).join(',')})
  GROUP BY id, name, name_zh, description, description_zh, type`;
      await queryStream(parentLablSql, row => {
        const [id, parents] = row;
        const parentsData = parents.map(([parent_id, parentName, parentName_zh, parent_type]) => ({
          id: parent_id,
          name: parentName,
          name_zh: parentName_zh,
          type: parent_type,
        }));
        updateMetaData(join(exportBasePath, id.substring(1), 'meta.json'), {
          id, labels: parentsData,
        });
      });

      const topReposSql = `SELECT lid, groupArray([p, name]) FROM
(
  SELECT lid, p, name, o FROM
  (
    SELECT l.id AS lid, g.platform AS p, g.org_login AS name, g.openrank AS o
    FROM
      (SELECT platform, org_id, argMax(org_login, created_at) AS org_login, SUM(openrank) AS openrank
      FROM global_openrank WHERE type='Repo' AND (org_id IN (SELECT entity_id FROM flatten_labels WHERE entity_type='Org'))
      AND toYear(created_at) >= toYear(now()) - 1
      GROUP BY platform, org_id) g,
      (SELECT * FROM flatten_labels WHERE type IN (${labels.map(label => `'${label}'`).join(',')})) l
    WHERE
     (g.platform = l.platform AND g.org_id = l.entity_id AND l.entity_type='Org')
    UNION ALL
    SELECT l.id AS lid, g.platform AS p, g.repo_name AS name, g.openrank AS o
    FROM
      (SELECT platform, repo_id, argMax(repo_name, created_at) AS repo_name, SUM(openrank) AS openrank
      FROM global_openrank WHERE type='Repo' AND (repo_id IN (SELECT entity_id FROM flatten_labels WHERE entity_type='Repo'))
      AND toYear(created_at) >= toYear(now()) - 1
      GROUP BY platform, repo_id) g,
      (SELECT * FROM flatten_labels WHERE type IN (${labels.map(label => `'${label}'`).join(',')})) l
    WHERE
     (g.platform = l.platform AND g.repo_id = l.entity_id AND l.entity_type='Repo')
    )
  ORDER BY o DESC
)
GROUP BY lid`;
      await queryStream(topReposSql, row => {
        const [lid, repos] = row;
        if (repos[0]?.[1]) owners.set(lid, repos[0][1].split('/')[0]);
        updateMetaData(join(exportBasePath, lid.substring(1), 'meta.json'), {
          repos: ((() => {
            const result: { platform: string, name: string }[] = [];
            for (let i = 0; i < repos.length; i++) {
              const [platform, repoName] = repos[i];
              result.push({ platform, name: repoName });
              if (!repoName.includes('/')) {
                // Remove all subsequent items that contain this repoName + "/"
                const prefix = repoName + '/';
                for (let j = i + 1; j < repos.length;) {
                  const [, nextRepoName] = repos[j];
                  if (nextRepoName.startsWith(prefix)) {
                    repos.splice(j, 1);
                  } else {
                    j++;
                  }
                }
              }
            }
            return result;
          })()).slice(0, 5),
        });
      });

      const labelContributionDistributionSql = `SELECT label, groupArray(tuple(country, country_zh, developer_count, ROUND(openrank, 2))) FROM
(SELECT l.id AS label, c.country AS country, c.country_zh, COUNT(DISTINCT o.actor_id) AS developer_count, SUM(o.openrank) AS openrank FROM 
  (SELECT actor_id, repo_id, org_id, openrank FROM normalized_community_openrank WHERE created_at >= now() - INTERVAL 1 YEAR AND platform='GitHub'
  AND (repo_id IN (SELECT entity_id FROM flatten_labels WHERE type IN (${labels.map(label => `'${label}'`).join(',')}) AND entity_type='Repo' AND platform='GitHub') OR
  org_id IN (SELECT entity_id FROM flatten_labels WHERE type IN (${labels.map(label => `'${label}'`).join(',')}) AND entity_type='Org' AND platform='GitHub'))) o,
  (SELECT id, entity_type, entity_id FROM flatten_labels WHERE type IN (${labels.map(label => `'${label}'`).join(',')}) AND platform='GitHub') l,
  (SELECT id, country, country_zh FROM user_info WHERE country != '') c
WHERE ((o.repo_id=l.entity_id AND l.entity_type='Repo') OR (o.org_id=l.entity_id AND l.entity_type='Org'))
  AND (l.entity_type != 'Org' OR (l.id, 'GitHub', o.repo_id) NOT IN (${projectRepoMatches}))
  AND o.actor_id=c.id
GROUP BY label, country, country_zh
ORDER BY openrank DESC)
GROUP BY label`;
      await queryStream(labelContributionDistributionSql, row => {
        const [label, contributions] = row;
        updateMetaData(join(exportBasePath, label.substring(1), 'meta.json'), {
          contributions: contributions.map(([country, country_zh, developers, openrank]) =>
            ({ country, country_zh, developers: +developers, openrank: +openrank })),
        });
      });

      const childrenFor = buildLabelChildren(rows, owners, projectOpenrank);
      for (const { id, type } of rows.values()) {
        if (!labels.includes(type)) continue;
        updateMetaData(join(exportBasePath, id.substring(1), 'meta.json'), { children: childrenFor(id) });
      }
    };

    // export label data
    const exportLabelData = async () => {
      logger.info('Start to export repo label data.');
      const labelPriority = new Map<string, number>([
        ['Project', 1],
        ['Tech-0', 2],
        ['Community', 3],
        ['University-0', 4],
        ['Institution-0', 5],
        ['Company', 6],
        ['Foundation', 7],
        ['Division-0', 8],
      ]);
      const repoLabels = await query(`SELECT p, n, arrayDistinct(groupArray(tuple(li, ln, lt))) FROM
(SELECT o.platform AS p, o.repo_name AS n, l.id AS li, l.name ln, l.type AS lt FROM
  (SELECT platform, repo_id, any(org_id) AS org_id, argMax(repo_name, created_at) AS repo_name FROM
  global_openrank WHERE type = 'Repo' AND (platform, repo_id) IN (SELECT platform, id FROM export_repo)
  AND (platform, repo_id) NOT IN (SELECT platform, id FROM repo_info GROUP BY platform, id HAVING argMax(status, created_at) = 'not_found')
  GROUP BY platform, repo_id) o,
  (SELECT * FROM flatten_labels WHERE type IN ('Project', 'Community', 'Foundation', 'Company', 'Tech-0', 'University-0', 'Institution-0', 'Division-0')) l
WHERE o.platform=l.platform AND ((o.repo_id=l.entity_id AND l.entity_type='Repo') OR (o.org_id=l.entity_id AND l.entity_type='Org')))
GROUP BY p, n`);
      for (const [platform, repoName, labels] of repoLabels) {
        updateMetaData(join(exportBasePath, platform.toLowerCase(), repoName, 'meta.json'), {
          labels: labels.map(([labelId, labelName, labelType]) => ({
            id: labelId,
            name: labelName,
            type: labelType,
          })).sort((a, b) => labelPriority.get(b.type)! - labelPriority.get(a.type)!),
        });
      }
      logger.info('Export repo label data done.');
    };

    const exportUserInfo = async () => {
      logger.info('Start to export user info.');
      const userInfoQuery = `SELECT platform, login, location, bio, name, company
      FROM user_info WHERE (platform, id) IN (SELECT platform, id FROM ${exportUserTableName}) AND 
      (platform, id) NOT IN (SELECT 'GitHub', id FROM gh_user_info GROUP BY id HAVING argMax(status, created_at) = 'not_found')`;
      await queryStream(userInfoQuery, row => {
        const [platform, login, location, bio, name, company] = row;
        updateMetaData(join(exportBasePath, platform.toLowerCase(), login, 'meta.json'), {
          info: {
            location: location ?? undefined,
            bio: bio ?? undefined,
            name: name ?? undefined,
            company: company ?? undefined,
          }
        });
      });
      logger.info('Export user info done');
    }

    const exportTalentBaseline = async () => {
      logger.info('Start to export talent baseline.');
      // 使用中位数作为 baseline（代表典型活跃开发者），避免长尾/极端样本拉偏均值
      const baselineSql = `
        SELECT
          quantile(0.5)(multiIf(code_quality = 1, 1, code_quality = 2, 0.8, code_quality = 3, 0.6, code_quality = 4, 0.4, 0.2)) AS codeQuality,
          quantile(0.5)(multiIf(pr_title_and_description_quality = 1, 1, pr_title_and_description_quality = 2, 0.8, pr_title_and_description_quality = 3, 0.6, pr_title_and_description_quality = 4, 0.4, 0.2)) AS prTitleAndDescriptionQuality,
          quantile(0.5)((5 - value_level) * 0.2 / 0.8) AS valueLevel
        FROM pull_info
        WHERE code_quality > 0 AND pr_title_and_description_quality > 0 AND value_level > 0
      `;
      const issueBaselineSql = `
        SELECT quantile(0.5)(multiIf(information_quality = 1, 0.2, information_quality = 2, 0.4, information_quality = 3, 0.6, information_quality = 4, 0.8, 1)) AS issueQuality
        FROM issue_info
        WHERE information_quality > 0
      `;
      // openrank：baseline 使用中位数，满刻度使用 P99.9，过滤年度贡献<1 的长尾避免拉低
      const openrankBaselineSql = `
        SELECT
          quantile(0.5)(total_openrank) AS openrank,
          quantile(0.999)(total_openrank) AS maxOpenrank
        FROM (
          SELECT actor_id, sum(openrank) AS total_openrank
          FROM normalized_community_openrank_with_bot
          WHERE toYear(created_at) = toYear(now())
          GROUP BY actor_id
          HAVING total_openrank >= 1
        )
      `;
      // 七级分级门槛数组 [SSS, SS, S, A, B, C, D]，每年独立计算（2015至今）：
      //   SSS: Top 0.1% (>= P99.9)
      //   SS : Top 1%   (>= P99)
      //   S  : Top 3%   (>= P97)
      //   A  : Top 5%   (>= P95)
      //   B  : Top 10%  (>= P90)
      //   C  : Top 20%  (>= P80)
      //   D  : 其余（>=0，兜底）
      const openrankTiersSql = `
        SELECT
          year,
          quantiles(0.999, 0.99, 0.97, 0.95, 0.90, 0.80)(total_openrank) AS tiers
        FROM (
          SELECT actor_id, toYear(created_at) AS year, sum(openrank) AS total_openrank
          FROM normalized_community_openrank_with_bot
          WHERE toYear(created_at) >= 2015
          GROUP BY actor_id, year
          HAVING total_openrank >= 1
        )
        GROUP BY year
        ORDER BY year
      `;

      const [baselineResult, issueBaselineResult, openrankBaselineResult, openrankTiersResult] = await Promise.all([
        query(baselineSql),
        query(issueBaselineSql),
        query(openrankBaselineSql),
        query(openrankTiersSql),
      ]);

      const codeQualityVal = baselineResult.length > 0 ? +baselineResult[0][0] : 0;
      const prTitleVal = baselineResult.length > 0 ? +baselineResult[0][1] : 0;
      const valueLevelVal = baselineResult.length > 0 ? +baselineResult[0][2] : 0;
      const issueQualityVal = issueBaselineResult.length > 0 ? +issueBaselineResult[0][0] : 0;
      const openrankVal = openrankBaselineResult.length > 0 ? +openrankBaselineResult[0][0] : 0;
      const maxOpenrankVal = openrankBaselineResult.length > 0 ? +openrankBaselineResult[0][1] : 0;
      // openrankTiers 每年独立计算，key 为年份字符串，value 为七级阈值数组
      const openrankTiers: Record<string, number[]> = {};
      for (const row of openrankTiersResult) {
        const year = String(row[0]);
        const tierArr: any[] = row[1] ?? [];
        // tierArr 顺序与 SQL 中分位数列表一致：[P99.9, P99, P97, P95, P90, P80]
        openrankTiers[year] = [
          +(+tierArr[0] || 0).toFixed(2), // SSS
          +(+tierArr[1] || 0).toFixed(2), // SS
          +(+tierArr[2] || 0).toFixed(2), // S
          +(+tierArr[3] || 0).toFixed(2), // A
          +(+tierArr[4] || 0).toFixed(2), // B
          +(+tierArr[5] || 0).toFixed(2), // C
          0,                              // D（兜底）
        ];
      }

      const baseline = {
        maxCodeQuality: 100,
        codeQuality: processCodeQuality(codeQualityVal),
        prTitleAndDescriptionQuality: +(prTitleVal * 100).toFixed(2),
        maxPrTitleAndDescriptionQuality: 100,
        valueLevel: +(valueLevelVal * 100).toFixed(2),
        maxValueLevel: 100,
        issueQuality: +(issueQualityVal * 100).toFixed(2),
        maxIssueQuality: 100,
        openrank: +openrankVal.toFixed(2),
        maxOpenrank: +maxOpenrankVal.toFixed(2),
        openrankTiers,
      };

      writeFileSync(join(exportBasePath, 'talent_baseline.json'), JSON.stringify(baseline));
      logger.info('Export talent baseline done.');
    };

    const exportAllRepoList = async () => {
      const filePath = join(exportBasePath, 'repo_list.csv');
      writeFileSync(filePath, `id,platform,repo_name${EOL}`);
      const query = `SELECT
  e.id AS id,
  e.platform AS platform,
  any(e.repo_name) AS repo_name,
  argMax (g.openrank, g.created_at) AS openrank
FROM
  global_openrank g,
  ${exportRepoTableName} e
WHERE
  e.id = g.repo_id
  AND e.platform = g.platform
GROUP BY
  id, platform
ORDER BY
  openrank DESC`;
      await queryStream(query, row => {
        const [id, platform, name] = row;
        appendFileSync(filePath, `${id},${platform.toLowerCase()},${name}${EOL}`);
      });
      logger.info('Export repo list done.');
    };

    const exportAllUserList = async () => {
      const filePath = join(exportBasePath, 'user_list.csv');
      writeFileSync(filePath, `id,platform,actor_login${EOL}`);
      const query = `SELECT
  e.id AS id,
  e.platform AS platform,
  any(e.actor_login) AS actor_login,
  argMax (g.openrank, g.created_at) AS openrank
FROM
  global_openrank g,
  ${exportUserTableName} e
WHERE
  e.id = g.actor_id
  AND e.platform = g.platform
GROUP BY
  id, platform
ORDER BY
  openrank DESC`;
      await queryStream(query, row => {
        const [id, platform, login] = row;
        appendFileSync(filePath, `${id},${platform.toLowerCase()},${login}${EOL}`);
      });
      logger.info('Export user list done.');
    };

    await exportMetrics();
    if (!labelsOnly) {
      await exportTalentBaseline();
      await exportLabelData();
      await exportUserInfo();
      await exportAllRepoList();
      await exportAllUserList();
    }
    await exportLabelMeta();

    logger.info(`Task monthly export done.`);
  }
};

module.exports = task;
