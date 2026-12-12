import { request as httpsRequest } from 'https';
import { URL } from 'url';
import { getLogger, waitFor } from '../utils';
import { DeadlineReachedError, DecisionQuota } from './decisionQuota';

export { DeadlineReachedError } from './decisionQuota';

export interface DecisionConfig {
  apiKey: string;
  endpoint: string;
  model: string;
  requestTimeoutMs: number;
  requestAttempts: number;
  retryBaseDelayMs: number;
}

export interface DecisionAnswer {
  type?: string;
  choice?: string;
  noul?: number;
  score?: number;
  probabilities?: Record<string, number>;
  confidence?: number;
}

export interface DecisionResponse {
  model?: string;
  request_id?: string;
  answers?: Record<string, DecisionAnswer>;
  usage?: { input_tokens?: number };
  latency_ms?: number;
}

class DecisionHttpError extends Error {
  constructor(readonly statusCode: number, code?: string, readonly retryAfterMs?: number) {
    super(`Decision API returned HTTP ${statusCode}${code ? ` (${code})` : ''}.`);
  }
}

class DecisionTransportError extends Error { }

class FatalDecisionError extends Error { }

const STABLE_DECISION_MODEL = 'decision-model';
const CALIBRATED_TOKENS_PER_MINUTE = 4_750_000;

export const positiveNumber = (value: unknown, fallback: number, maximum: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, maximum) : fallback;
};

export const positiveInteger = (value: unknown, fallback: number, maximum: number): number =>
  Math.floor(positiveNumber(Math.floor(Number(value)), fallback, maximum));

export const probability = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
};

export const clickhouseDateTime = (): string =>
  new Date().toISOString().slice(0, 19).replace('T', ' ');

export const resolveDecisionConfig = (raw: any): DecisionConfig => ({
  apiKey: raw.apiKey ?? '',
  endpoint: raw.endpoint ?? (raw.workspaceId
    ? `https://${raw.workspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone`
    : ''),
  model: raw.model === 'decision-model-preview' ? STABLE_DECISION_MODEL : (raw.model ?? STABLE_DECISION_MODEL),
  requestTimeoutMs: positiveInteger(raw.requestTimeoutMs, 60_000, 120_000),
  requestAttempts: positiveInteger(raw.requestAttempts, 3, 10),
  retryBaseDelayMs: positiveInteger(raw.retryBaseDelayMs, 1_000, 30_000),
});

let decisionQuota: DecisionQuota | undefined;

export const getDecisionQuota = (taskConfigs: any): DecisionQuota => {
  const raw = taskConfigs.decisionModel ?? {};
  decisionQuota ??= new DecisionQuota({
    concurrency: positiveInteger(raw.concurrency ?? taskConfigs.issueAnalysis?.concurrency, 20, 100),
    // Optional process-wide request ceiling and per-model token ceiling.
    requestsPerSecond: positiveNumber(raw.requestsPerSecond, 0, 5_000 / 60) || undefined,
    tokensPerMinute: positiveInteger(raw.tokensPerMinute, CALIBRATED_TOKENS_PER_MINUTE, 5_000_000),
  });
  return decisionQuota;
};

export const validateDecisionConfig = (config: DecisionConfig, configPath: string): URL => {
  if (!config.apiKey) throw new Error(`No API key configured. Set ${configPath}.apiKey in localConfig.`);
  if (!config.endpoint) {
    throw new Error(`No decision endpoint configured. Set ${configPath}.workspaceId or endpoint in localConfig.`);
  }
  const endpoint = new URL(config.endpoint);
  if (endpoint.protocol !== 'https:') throw new Error('The decision model endpoint must use HTTPS.');
  if (!endpoint.pathname.endsWith('/systemone')) {
    throw new Error('The decision model endpoint must end with /systemone.');
  }
  return endpoint;
};

const errorCode = (body: string): string | undefined => {
  try {
    const response = JSON.parse(body);
    const code = response?.error_code ?? response?.code ?? response?.error?.code;
    return typeof code === 'string' && /^[a-zA-Z0-9_.-]{1,120}$/.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
};

const retryAfterMs = (value: string | undefined): number | undefined => {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : undefined;
};

const postDecisionRequest = (
  config: DecisionConfig,
  endpoint: URL,
  body: string,
  deadline: number,
): Promise<DecisionResponse> => {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) throw new DeadlineReachedError('Task deadline reached.');

  return new Promise((resolve, reject) => {
    const req = httpsRequest(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', () => finish(new DecisionTransportError('Decision response was interrupted.')));
      response.on('end', () => {
        const status = response.statusCode ?? 0;
        const data = Buffer.concat(chunks).toString('utf8');
        if (status < 200 || status >= 300) {
          finish(new DecisionHttpError(status, errorCode(data), retryAfterMs(response.headers['retry-after'])));
          return;
        }
        try {
          finish(undefined, JSON.parse(data));
        } catch {
          finish(new Error('Decision API returned invalid JSON.'));
        }
      });
    });

    const timer = setTimeout(() => {
      const error = remainingMs <= config.requestTimeoutMs
        ? new DeadlineReachedError('Task deadline reached during decision request.')
        : new DecisionTransportError(`Decision request timed out after ${config.requestTimeoutMs}ms.`);
      finish(error);
      req.destroy();
    }, Math.min(remainingMs, config.requestTimeoutMs));
    function finish(error?: Error, response?: DecisionResponse): void {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(response!);
    }
    req.on('error', (error: NodeJS.ErrnoException) => {
      finish(new DecisionTransportError(`Decision request failed: ${error.code ?? 'connection error'}.`));
    });
    req.end(body);
  });
};

type DecisionSource = 'issue' | 'pullRequest';
const TOKEN_ESTIMATE_BAND_BYTES = 4 * 1024;

export const estimateDecisionTokens = (model: string, source: DecisionSource, bytes: number): number => {
  if (model !== STABLE_DECISION_MODEL) return bytes + 512;
  // Fit upper estimates to metered System One usage from the Issue and PR workload.
  // The two sets of questions have different fixed overhead and input-size scaling.
  return source === 'issue'
    ? Math.max(9_000, Math.ceil(4.5 * bytes - 35_000))
    : Math.max(7_500, 3 * bytes - 12_000);
};

export const createDecisionClient = (
  config: DecisionConfig,
  endpoint: URL,
  quota: DecisionQuota,
  source: DecisionSource,
) => {
  const stopOnUnavailable = source === 'pullRequest';
  const usageCorrections = new Map<number, number>();

  return async <Result>(payload: object, deadline: number, parse: (response: DecisionResponse) => Result): Promise<Result> => {
    const body = JSON.stringify(payload);
    const bytes = Buffer.byteLength(body);
    const sizeBand = Math.floor(bytes / TOKEN_ESTIMATE_BAND_BYTES);
    const baseEstimate = estimateDecisionTokens(config.model, source, bytes);
    const estimateTokens = () => Math.ceil(baseEstimate * (usageCorrections.get(sizeBand) ?? 1));
    let failures = 0;

    while (true) {
      let response: DecisionResponse | undefined;
      try {
        const release = await quota.acquire(config.model, estimateTokens, deadline);
        try {
          response = await postDecisionRequest(config, endpoint, body, deadline);
        } catch (error) {
          if (error instanceof DecisionHttpError && error.statusCode === 429) {
            quota.rateLimited(config.model, error.retryAfterMs);
          }
          throw error;
        } finally {
          const actualTokens = response?.usage?.input_tokens;
          if (typeof actualTokens === 'number' && Number.isFinite(actualTokens) && actualTokens > estimateTokens()) {
            usageCorrections.set(sizeBand, 1.05 * actualTokens / baseEstimate);
          }
          release(actualTokens);
        }
        return parse(response);
      } catch (error) {
        if (error instanceof DeadlineReachedError) throw error;
        // Shared cooldown controls these retries. The task deadline bounds the wait.
        if (error instanceof DecisionHttpError && error.statusCode === 429) continue;
        if (error instanceof DecisionHttpError && [401, 403].includes(error.statusCode)) {
          throw new FatalDecisionError(`Decision API authentication failed with HTTP ${error.statusCode}.`);
        }
        if (stopOnUnavailable && error instanceof DecisionHttpError && error.statusCode === 404) {
          throw new FatalDecisionError(error.message);
        }
        failures++;
        if (failures >= config.requestAttempts) {
          if (stopOnUnavailable && (error instanceof DecisionTransportError ||
            (error instanceof DecisionHttpError && error.statusCode >= 500))) {
            throw new FatalDecisionError(`Decision API unavailable after ${failures} attempts: ${error.message}`);
          }
          throw error;
        }
        const delayMs = config.retryBaseDelayMs * Math.pow(2, failures - 1);
        if (Date.now() + delayMs >= deadline) throw new DeadlineReachedError('Task deadline reached during retry backoff.');
        await waitFor(delayMs);
      }
    }
  };
};

export const requireAnswer = (response: DecisionResponse, key: string, type: string): DecisionAnswer => {
  const answer = response?.answers?.[key];
  if (!answer || answer.type !== type) throw new Error(`Decision response is missing a valid ${key} answer.`);
  if (type === 'choice' && typeof answer.choice !== 'string') {
    throw new Error(`Decision response contains an invalid ${key} choice.`);
  }
  if (type === 'noul' && !Number.isFinite(answer.noul)) {
    throw new Error(`Decision response contains an invalid ${key} probability.`);
  }
  return answer;
};

export const scoreLevel = (answer: DecisionAnswer, levelCount: number): number => {
  const levels = Object.entries(answer.probabilities ?? {})
    .map(([key, value]) => [Number(key), value] as const)
    .filter(([key, value]) => Number.isInteger(key) && key >= 0 && key < levelCount && Number.isFinite(value));
  if (levels.length > 0) return levels.sort((a, b) => b[1] - a[1])[0][0];
  if (!Number.isFinite(answer.score)) throw new Error('Decision response contains an invalid score.');
  return Math.max(0, Math.min(levelCount - 1, Math.round(answer.score!)));
};

export const runDecisionWorkers = async <Input extends { id: number | string; platform: string }, Output>(options: {
  candidates: Input[];
  concurrency: number;
  insertBatchSize: number;
  deadline: number;
  logger: ReturnType<typeof getLogger>;
  analyze: (candidate: Input) => Promise<Output>;
  saveResults: (results: Output[]) => Promise<void>;
  saveFailures: (failures: { candidate: Input; error: string }[]) => Promise<void>;
}): Promise<{ completed: number; failed: number; deadlineReached: boolean }> => {
  const { candidates, concurrency, insertBatchSize, deadline, logger, analyze, saveResults, saveFailures } = options;
  let cursor = 0;
  let completed = 0;
  let failed = 0;
  let deadlineReached = false;
  let fatalError: Error | undefined;

  const worker = async (): Promise<void> => {
    const results: Output[] = [];
    const failures: { candidate: Input; error: string }[] = [];
    const flush = async (): Promise<void> => {
      if (results.length > 0) await saveResults(results.splice(0));
      if (failures.length > 0) await saveFailures(failures.splice(0));
    };

    try {
      while (!fatalError && Date.now() < deadline && cursor < candidates.length) {
        const candidate = candidates[cursor++];
        try {
          results.push(await analyze(candidate));
          completed++;
        } catch (error) {
          if (error instanceof DeadlineReachedError) {
            deadlineReached = true;
            break;
          }
          if (error instanceof FatalDecisionError) throw error;
          failed++;
          failures.push({ candidate, error: error instanceof Error ? error.message : String(error) });
          logger.warn(`Analysis failed for ${candidate.platform}/${candidate.id}: ${error}`);
        }
        if (results.length + failures.length >= insertBatchSize) await flush();
      }
    } catch (error) {
      fatalError ??= error instanceof Error ? error : new Error(String(error));
    } finally {
      try {
        await flush();
      } catch (error) {
        fatalError ??= error instanceof Error ? error : new Error(String(error));
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, worker));
  if (fatalError) throw fatalError;
  return { completed, failed, deadlineReached: deadlineReached || (Date.now() >= deadline && cursor < candidates.length) };
};
