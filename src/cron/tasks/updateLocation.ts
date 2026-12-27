import { get } from 'https';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { Task } from '..';
import getConfig from '../../config';
import { insertRecords, query } from '../../db/clickhouse';
import { normalizeLocation, normalizedLocationSql } from '../../location';
import { getLogger } from '../../utils';

interface GeocodingResponse {
  status: string;
  results: Array<{
    address_components: Array<{ types: string[]; long_name: string }>;
    geometry: { location: { lat: number; lng: number } };
  }>;
}

// The legacy Maps SDK patches https.request globally and breaks ClickHouse.
// Use a per-request agent so local proxy settings only affect Google traffic.
function geocode(url: URL, agent?: HttpsProxyAgent<string>): Promise<GeocodingResponse> {
  return new Promise((resolve, reject) => {
    const options = { agent, signal: AbortSignal.timeout(30_000) };
    const req = get(url, options, res => {
      res.on('error', reject);
      if (res.statusCode !== 200) {
        res.resume();
        resolve({ status: `HTTP_${res.statusCode}`, results: [] });
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
  });
}

/**
 * This task is used to update user location to standard address
 */
const task: Task = {
  cron: '*/2 * * * *',
  singleInstance: true,
  callback: async () => {
    const config = await getConfig();
    const logger = getLogger('updateLocation');
    const key = config.google.map.key;
    if (!key) throw new Error('Google Maps API key is missing');
    const proxy = process.env.https_proxy || process.env.http_proxy;
    const agent = proxy ? new HttpsProxyAgent(proxy) : undefined;

    // create info table
    const createTableQuery = `
    CREATE TABLE IF NOT EXISTS location_info
    (
      \`location\` String,
      \`status\` Enum('normal' = 1, 'invalid' = 2),
      \`country\` LowCardinality(String),
      \`administrative_area_level_1\` LowCardinality(String),
      \`administrative_area_level_2\` LowCardinality(String),
      \`locality\` LowCardinality(String),
      \`longitude\` Float32,
      \`latitude\` Float32
    )
    ENGINE = ReplacingMergeTree
    ORDER BY (location)
    SETTINGS index_granularity = 8192`;
    await query(createTableQuery);

    const locationQuery = `SELECT DISTINCT ${normalizedLocationSql('location')} AS clean_location
      FROM gh_user_info
      WHERE location != '' AND clean_location != ''
        AND clean_location NOT IN (SELECT location FROM location_info)
      LIMIT 10`;
    const results = await query<string[]>(locationQuery);
    const locations = new Set(results.map(([value]) => normalizeLocation(value)).filter(Boolean));

    // Request URLs contain both an API key and a user-supplied address.
    const items: Array<Record<string, string | number>> = [];
    for (const location of locations) {
      const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
      url.search = new URLSearchParams({ address: location, key }).toString();
      try {
        const { status, results: matches } = await geocode(url, agent);
        if (status === 'ZERO_RESULTS' || status === 'INVALID_REQUEST') {
          items.push({ location, status: 'invalid' });
          continue;
        }
        if (status !== 'OK') {
          logger.warn(`Geocoding deferred, status=${status}`);
          if (['HTTP_401', 'HTTP_403', 'HTTP_429', 'REQUEST_DENIED', 'OVER_DAILY_LIMIT', 'OVER_QUERY_LIMIT'].includes(status)) break;
          continue;
        }
        const match = matches?.[0];
        const point = match?.geometry?.location;
        if (!Number.isFinite(point?.lat) || !Number.isFinite(point?.lng)) {
          logger.warn('Geocoding deferred, missing coordinates');
          continue;
        }
        const item: Record<string, string | number> = {
          location, status: 'normal', latitude: point.lat, longitude: point.lng,
        };
        for (const field of ['country', 'administrative_area_level_1', 'administrative_area_level_2', 'locality']) {
          const component = match.address_components.find(c => c.types.includes(field));
          if (component) item[field] = normalizeLocation(component.long_name);
        }
        items.push(item);
      } catch {
        logger.warn('Geocoding deferred, request failed or response was unreadable');
      }
    }

    if (items.length > 0) {
      await insertRecords(items, 'location_info');
    }
    const normal = items.filter(item => item.status === 'normal').length;
    logger.info(`Locations selected=${locations.size}, inserted=${items.length}, normal=${normal}, invalid=${items.length - normal}, deferred=${locations.size - items.length}`);
  }
};

module.exports = task;
