import { normalizedLocationSql } from '../location';

// Keep the three-hour cadence but avoid the top-of-hour refreshes.
export const userInfoRefresh = 'REFRESH EVERY 3 HOUR OFFSET 20 MINUTE';

export const userInfoQuery = `WITH
country_labels AS (
    SELECT
        id,
        name,
        name_zh,
        data,
        children,
        arrayJoin(arrayDistinct(arrayConcat((CASE
            WHEN data != '' AND JSONHas(data, 'includes')
            THEN arrayMap(x -> lower(x), JSONExtract(data, 'includes', 'Array(String)'))
            ELSE []
        END), [lower(name), lower(name_zh)]))) AS includes_lower
    FROM labels
    WHERE type = 'Division-0'
),
province_labels AS (
    SELECT
        pl.id,
        pl.name,
        pl.name_zh,
        pl.data,
        cl.id AS parent_country_id,
        arrayJoin(arrayDistinct(arrayConcat((CASE
            WHEN data != '' AND JSONHas(data, 'includes')
            THEN arrayMap(x -> lower(x), JSONExtract(data, 'includes', 'Array(String)'))
            ELSE []
        END), [lower(name), lower(name_zh)]))) AS includes_lower
    FROM labels pl
    INNER JOIN (
        SELECT id, arrayJoin(arrayDistinct(children)) AS child_id
        FROM labels
        WHERE type = 'Division-0'
    ) AS cl ON pl.id = cl.child_id
    WHERE pl.type = 'Division-1'
),
-- Read the latest normal profile as a unit. A cleared location must stay empty.
profiles AS (
    SELECT
        id,
        argMax(tuple(bio, email, name, company, twitter_username, location), updated_at) AS profile
    FROM gh_user_info
    WHERE status = 'normal'
    GROUP BY id
),
-- Keep the existing login scope. Prefer GitHub when the latest timestamps tie.
logins AS (
    SELECT actor_id, argMax(actor_login, (created_at, platform = 'GitHub', actor_login)) AS login
    FROM global_openrank
    WHERE actor_id != 0
    GROUP BY actor_id
),
-- Aliases can match several divisions. Prefer a province match, then stable IDs.
addresses AS (
    SELECT
        location,
        argMin(
            (country_id, country, country_zh, province_id, province, province_zh, city),
            (empty(province_id), country_id, province_id)
        ) AS address
    FROM (
        SELECT
          li.location AS location,
          if(li.country IN ['Macao', 'Hong Kong', 'Taiwan', 'Hong Kong SAR', 'Macao SAR'], 'China', li.country) AS original_country,
          if(li.country IN ['Macao', 'Hong Kong', 'Taiwan', 'Hong Kong SAR', 'Macao SAR'], li.country, li.administrative_area_level_1) AS original_province,
          country_matched.id AS country_id,
          country_matched.name AS country,
          country_matched.name_zh AS country_zh,
          province_matched.id AS province_id,
          COALESCE(province_matched.name, '') AS province,
          COALESCE(province_matched.name_zh, '') AS province_zh,
          if(li.country IN ['Macao', 'Hong Kong', 'Taiwan', 'Hong Kong SAR', 'Macao SAR'], li.administrative_area_level_1, li.administrative_area_level_2) AS city
        FROM location_info li
        LEFT JOIN country_labels country_matched ON country_matched.includes_lower = lower(original_country)
        LEFT JOIN province_labels province_matched ON province_matched.parent_country_id = country_matched.id AND original_province !='' AND province_matched.includes_lower = lower(original_province)
        WHERE
          li.status = 'normal'
    )
    GROUP BY location
)
SELECT
    'GitHub' AS platform,
    gu.id AS id,
    CAST(go.login AS String) AS login,
    gu.profile.1 AS bio,
    gu.profile.2 AS email,
    gu.profile.3 AS name,
    gu.profile.4 AS company,
    gu.profile.5 AS twitter_username,
    l.location AS location,
    l.address.1 AS country_id,
    l.address.2 AS country,
    l.address.3 AS country_zh,
    l.address.4 AS province_id,
    l.address.5 AS province,
    l.address.6 AS province_zh,
    l.address.7 AS city
FROM profiles AS gu
LEFT JOIN logins AS go ON gu.id = go.actor_id
LEFT JOIN addresses AS l ON ${normalizedLocationSql('gu.profile.6')} = l.location
-- Stream ordered profiles and let large groups and sorts spill to disk.
SETTINGS
    optimize_aggregation_in_order = 1,
    max_threads = 3,
    max_bytes_before_external_group_by = 2147483648,
    max_bytes_before_external_sort = 1073741824,
    max_memory_usage = 21474836480`;
