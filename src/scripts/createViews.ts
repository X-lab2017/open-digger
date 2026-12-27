import { userInfoQuery, userInfoRefresh } from "./userInfoView";
import { query } from "../db/clickhouse";

(async () => {
  const createUserView = async () => {
    await query(`DROP TABLE IF EXISTS user_info`);
    const createViewQuery = `
CREATE MATERIALIZED VIEW IF NOT EXISTS user_info
${userInfoRefresh}
(
    \`platform\` LowCardinality(String),
    \`id\` UInt64,
    \`login\` String,
    \`bio\` String,
    \`email\` String,
    \`name\` String,
    \`company\` String,
    \`twitter_username\` String,
    \`location\` String,
    \`country_id\` LowCardinality(String),
    \`country\` LowCardinality(String),
    \`country_zh\` LowCardinality(String),
    \`province_id\` LowCardinality(String),
    \`province\` LowCardinality(String),
    \`province_zh\` LowCardinality(String),
    \`city\` String
)
ENGINE = MergeTree()
ORDER BY (id, platform)
AS
${userInfoQuery}`;
    await query(createViewQuery);
  };

  const createNameView = async () => {
    // The name view is used to store the name info for the repos and orgs
    // Leave room after user_info, which also reads global_openrank at :20.
    // OpenRank is used for sorting the repos and orgs
    await query(`DROP TABLE IF EXISTS name_info`);
    const createViewQuery = `
CREATE MATERIALIZED VIEW IF NOT EXISTS name_info
REFRESH EVERY 1 DAY OFFSET 27 MINUTE
ENGINE = MergeTree()
ORDER BY (id, platform)
POPULATE
AS
SELECT
  platform,
  repo_id AS id,
  argMax(repo_name, created_at) AS name,
  SUM(openrank) AS openrank,
  CAST('Repo','Enum8(\\\'Repo\\\'=1, \\\'Org\\\'=2, \\\'User\\\'=3)') AS type
FROM global_openrank g
WHERE g.type='Repo'
GROUP BY repo_id, platform
UNION ALL
SELECT
  platform,
  org_id AS id,
  argMax(org_login, created_at) AS name,
  SUM(openrank) AS openrank,
  CAST('Org','Enum8(\\\'Repo\\\'=1, \\\'Org\\\'=2, \\\'User\\\'=3)') AS type
FROM global_openrank g
WHERE g.type='Repo'
GROUP BY org_id, platform
UNION ALL
SELECT
  platform,
  actor_id AS id,
  argMax(actor_login, created_at) AS name,
  SUM(openrank) AS openrank,
  CAST('User','Enum8(\\\'Repo\\\'=1, \\\'Org\\\'=2, \\\'User\\\'=3)') AS type
FROM global_openrank g
WHERE g.type='User'
GROUP BY actor_id, platform
`;
    await query(createViewQuery);
  };

  const createFlattenLabelView = async () => {
    // The flatten_labels view is used to store the flatten label info for the repos, orgs and users
    // Refresh first each day, before the hourly pull and issue views.
    // Label imports can also request an immediate refresh.
    await query(`DROP TABLE IF EXISTS flatten_labels`);
    const createViewQuery = `
CREATE MATERIALIZED VIEW IF NOT EXISTS flatten_labels
REFRESH EVERY 1 DAY
(
  id LowCardinality(String),
  type LowCardinality(String),
  name LowCardinality(String),
  name_zh LowCardinality(String),
  description String,
  description_zh String,
  platform LowCardinality(String),
  entity_id UInt64,
  entity_type Enum8('Repo'=1, 'Org'=2, 'User'=3)
)
ENGINE = MergeTree()
ORDER BY (id, platform)
POPULATE
AS
WITH l AS (SELECT id, type, name, name_zh, description, description_zh, p.name AS platform, p.repos AS repos, p.orgs AS orgs, p.users AS users FROM labels ARRAY JOIN platforms AS p)
SELECT id, type, name, name_zh, description, description_zh, platform, arrayJoin(repos) AS entity_id, 'Repo' AS entity_type FROM l
UNION ALL
SELECT id, type, name, name_zh, description, description_zh, platform, arrayJoin(orgs) AS entity_id, 'Org' AS entity_type FROM l
UNION ALL
SELECT id, type, name, name_zh, description, description_zh, platform, arrayJoin(users) AS entity_id, 'User' AS entity_type FROM l
`;
    await query(createViewQuery);
  };

  const createPullsWitLabelView = async () => {
    // The pulls_with_label view is used to store the pull requests with label info for the pull requests
    // Read the refreshed labels before pull analysis starts at :55.
    await query(`DROP TABLE IF EXISTS pulls_with_label`);
    const createViewQuery = `
CREATE MATERIALIZED VIEW IF NOT EXISTS pulls_with_label
REFRESH EVERY 1 HOUR OFFSET 12 MINUTE
(
  id UInt64,
  platform LowCardinality(String)
) ENGINE = MergeTree()
ORDER BY (id, platform)
POPULATE
AS
SELECT
  issue_id AS id,
  platform
FROM events WHERE type = 'PullRequestEvent' AND action = 'opened' AND actor_login NOT LIKE '%[bot]%'
AND (platform, actor_id) NOT IN (SELECT platform, entity_id FROM flatten_labels WHERE id = ':bot' AND entity_type = 'User')
AND toYear(created_at) >= 2025
AND (((platform, repo_id) IN (SELECT platform, entity_id FROM flatten_labels WHERE entity_type = 'Repo'))
   OR ((platform, org_id) IN (SELECT platform, entity_id FROM flatten_labels WHERE entity_type = 'Org')))
GROUP BY id, platform
`;
    await query(createViewQuery);
  };

  const createIssuesWithLabelView = async () => {
    // The issues_with_label view is used to store the issues with label info for the issues
    // Leave 20 minutes for the issue refresh before analysis at the next hour.
    await query(`DROP TABLE IF EXISTS issues_with_label`);
    const createViewQuery = `
CREATE MATERIALIZED VIEW IF NOT EXISTS issues_with_label
REFRESH EVERY 1 HOUR OFFSET 40 MINUTE
(
  id UInt64,
  platform LowCardinality(String),
  repo_name LowCardinality(String),
  issue_number UInt64,
  issue_title String,
  body String
) ENGINE = MergeTree()
ORDER BY (id, platform)
POPULATE
AS
SELECT
  issue_id AS id,
  platform,
  argMax(repo_name, created_at) AS repo_name,
  argMax(issue_number, created_at) AS issue_number,
  argMax(issue_title, created_at) AS issue_title,
  argMax(body, created_at) AS body
FROM events WHERE type = 'IssuesEvent' AND action = 'opened'
AND toYear(created_at) >= 2020
AND (((platform, repo_id) IN (SELECT platform, entity_id FROM flatten_labels WHERE entity_type = 'Repo'))
   OR ((platform, org_id) IN (SELECT platform, entity_id FROM flatten_labels WHERE entity_type = 'Org')))
GROUP BY id, platform
`;
    await query(createViewQuery);
  };

  const createLabelHierarchyView = async () => {
    await query(`DROP TABLE IF EXISTS label_hierarchy`);
    const createViewQuery = `
CREATE MATERIALIZED VIEW IF NOT EXISTS label_hierarchy
REFRESH EVERY 1 DAY OFFSET 4 MINUTE
(
  id String,
  type LowCardinality(String),
  name String,
  name_zh String,
  description String,
  description_zh String,
  parent_id LowCardinality(String),
  parent_type LowCardinality(String),
  parent_name String,
  parent_name_zh String,
  level UInt8
)
ENGINE = MergeTree()
ORDER BY (id, type)
POPULATE
AS
WITH RECURSIVE project_hierarchy AS (
    SELECT 
        id,
        type,
        name,
        name_zh,
        children,
        CAST([], 'Array(String)') AS parent_ids,
        0 AS level
    FROM labels
    UNION ALL
    SELECT 
        p.id,
        p.type,
        p.name,
        p.name_zh,
        p.children,
        arrayConcat(ph.parent_ids, [ph.id]) AS parent_ids,
        ph.level + 1 AS level
    FROM labels p
    JOIN project_hierarchy ph ON has(p.children, ph.id)
)
SELECT 
    p.id AS id,
    any(p.type) AS type,
    any(p.name) AS name,
    any(p.name_zh) AS name_zh,
    any(p.description) AS description,
    any(p.description_zh) AS description_zh,
    h.id AS parent_id,
    any(h.type) AS parent_type,
    any(h.name) AS parent_name,
    any(h.name_zh) AS parent_name_zh,
    any(h.level) AS level
FROM labels p
JOIN project_hierarchy h ON has(h.parent_ids, p.id) OR h.id = p.id
WHERE p.id != h.id
GROUP BY id, parent_id
`;
    await query(createViewQuery);
  };

  await createUserView();
  await createNameView();
  await createFlattenLabelView();
  await createPullsWitLabelView();
  await createIssuesWithLabelView();
  await createLabelHierarchyView();
})();
