import { Octokit } from '@octokit/rest';
import { createHash } from 'crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';
import { insertRecords } from '../db/clickhouse';
import { getLogger, waitFor } from '../utils';

const logger = getLogger('GitHubRequests');
const hour = 3_600_000;
const nextRequests = new Map<string, Promise<void>>();

// Optional input from a co-located service. A stale or missing measurement
// must not release the shared token at the full standalone rate.
async function sharedInterval(file: string): Promise<number> {
  let paused = false;
  for (;;) {
    try {
      const { validUntil, intervalMs } = JSON.parse(readFileSync(file, 'utf8'));
      if (validUntil > Date.now() && Number.isSafeInteger(intervalMs) && intervalMs > 0) {
        if (paused) logger.info('Shared GitHub request budget available again');
        return intervalMs;
      }
    } catch {
      // The external budget monitor may still be starting.
    }
    if (!paused) logger.warn('Pausing shared GitHub requests until a fresh budget is available');
    paused = true;
    await waitFor(15_000);
  }
}

// One cron process owns the rate directory. Serialize admissions per token across
// REST and GraphQL, persisting the next slot before sending even on retries.
async function reserveRequest(path: string, spacing: number, sharedFile?: string): Promise<void> {
  const state = existsSync(path)
    ? JSON.parse(readFileSync(path, 'utf8'))
    : { nextAt: 0, startedAt: Date.now(), requests: 0 };
  for (;;) {
    const delay = sharedFile ? Math.max(spacing, await sharedInterval(sharedFile)) : spacing;
    const wait = Math.max(state.nextAt, (state.lastAt ?? 0) + delay) - Date.now();
    if (wait <= 0) break;
    await waitFor(Math.min(wait, 15_000));
  }
  const now = Date.now();
  if (now - state.startedAt >= hour) {
    state.startedAt = now;
    state.requests = 0;
  }
  state.lastAt = now;
  state.nextAt = now + spacing;
  state.requests++;
  writeFileSync(path + '.tmp', JSON.stringify(state), { mode: 0o600 });
  renameSync(path + '.tmp', path);
}

export function githubClient(token: string, userAgent: string, shared = false): Octokit {
  if (!token) throw new Error('Missing GitHub token');
  const directory = process.env.OPENDIGGER_GITHUB_RATE_DIR;
  if (!directory) return new Octokit({ auth: token, userAgent });
  const fingerprint = createHash('sha256').update(token).digest('hex').slice(0, 20);
  const path = join(directory, fingerprint + '.json');
  const sharedDelay = shared ? Number(process.env.OPENDIGGER_SHARED_INTERVAL_MS ?? 0) : 0;
  const sharedFile = shared ? process.env.OPENDIGGER_SHARED_INTERVAL_FILE : undefined;
  const spacing = Math.max(800, sharedDelay || 0);

  const pacedFetch = async (url: string, options: RequestInit): Promise<Response> => {
    // Only retry reads. The GraphQL calls used here are queries, never mutations.
    const readOnly = options.method === 'GET' || (options.method === 'POST' &&
      new URL(url).pathname === '/graphql' && typeof options.body === 'string' &&
      /^\s*query\b/.test(JSON.parse(options.body).query));
    let retries = readOnly ? 1 : 0;
    let redirects = 0;
    while (redirects <= 5) {
      const previous = nextRequests.get(path) ?? Promise.resolve();
      const admission = previous.then(() => reserveRequest(path, spacing, sharedFile));
      nextRequests.set(path, admission.catch(() => undefined));
      await admission;
      let response: Response;
      try {
        response = await fetch(url, {
          ...options, redirect: 'manual', signal: AbortSignal.timeout(60_000),
        });
      } catch (error) {
        if (!retries) throw error;
        retries--;
        continue;
      }
      if (retries && [502, 503, 504].includes(response.status) && !response.headers.has('retry-after')) {
        await response.body?.cancel();
        retries--;
        continue;
      }
      const location = response.headers.get('location');
      if (response.status < 300 || response.status > 399 || !location) return response;
      await response.body?.cancel();
      const destination = new URL(location, url);
      if (destination.origin !== 'https://api.github.com') throw new Error('Unexpected GitHub redirect');
      url = destination.href;
      redirects++;
    }
    throw new Error('Too many GitHub redirects');
  };
  return new Octokit({ auth: token, userAgent, request: { fetch: pacedFetch } });
}

export async function writeBatch(table: string, items: any[]): Promise<void> {
  if (!items.length) return;
  await insertRecords(items, table);
  const normal = items.filter(item => item.status === 'normal').length;
  const tooLarge = items.filter(item => item.status === 'too_large').length;
  const tooLargeSummary = tooLarge ? `, too_large=${tooLarge}` : '';
  logger.info(`Inserted ${items.length} rows into ${table}, normal=${normal}, not_found=${items.length - normal - tooLarge}${tooLargeSummary}`);
  items.length = 0;
}
