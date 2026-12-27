import assert from 'assert';
import { query } from '../src/db/clickhouse';
import { userInfoQuery, userInfoRefresh } from '../src/scripts/userInfoView';

describe('User profile refresh', () => {
  it('keeps the three-hour interval and staggers the start', () => {
    assert.strictEqual(userInfoRefresh, 'REFRESH EVERY 3 HOUR OFFSET 20 MINUTE');
  });

  it('joins one latest normal profile to one login and one address', async () => {
    // Use only inline data. The CI connection does not need to change query settings.
    const sql = userInfoQuery.split('\nSETTINGS')[0].replace(/^WITH/, `WITH
      gh_user_info AS (
        SELECT id, updated_at, status, name, location, '' AS bio, '' AS email,
          '' AS company, '' AS twitter_username
        FROM values('id UInt64, updated_at UInt32, status String, name String, location String',
          (1, 1, 'normal', 'previous', 'London'),
          (1, 2, 'normal', 'current', concat(char(8), 'Paris')),
          (1, 3, 'not_found', '', ''),
          (2, 1, 'normal', 'old', 'Paris'),
          (2, 2, 'normal', 'cleared', ''),
          (3, 1, 'not_found', '', ''),
          (4, 1, 'normal', 'unknown', 'Unknown'))
      ),
      global_openrank AS (
        SELECT * FROM values('actor_id UInt64, created_at UInt32, actor_login String, platform String',
          (1, 1, 'old', 'GitHub'), (1, 2, 'current', 'GitHub'), (1, 2, 'other', 'GitLab'))
      ),
      location_info AS (
        SELECT location, status, 'France' AS country, 'IDF' AS administrative_area_level_1,
          'Paris' AS administrative_area_level_2
        FROM values('location String, status String', ('Paris', 'normal'), ('Unknown', 'invalid'))
      ),
      labels AS (
        SELECT id, type, name, name AS name_zh, '' AS data, children
        FROM values('id String, type String, name String, children Array(String)',
          ('FR', 'Division-0', 'France', ['FR-A', 'FR-B']),
          ('FR-B', 'Division-1', 'IDF', []), ('FR-A', 'Division-1', 'IDF', []))
      ),`);
    const rows = await query<string[]>(`
      SELECT toString(id), name, login, location, country_id, province_id, city
      FROM (${sql}\n) ORDER BY id`);
    assert.deepStrictEqual(rows, [
      ['1', 'current', 'current', 'Paris', 'FR', 'FR-A', 'Paris'],
      ['2', 'cleared', '', '', '', '', ''],
      ['4', 'unknown', '', '', '', '', ''],
    ]);
  });
});
