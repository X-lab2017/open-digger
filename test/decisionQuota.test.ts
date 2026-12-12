import { strict as assert } from 'assert';
import { EventEmitter } from 'events';
import { createDecisionClient, estimateDecisionTokens, resolveDecisionConfig } from '../src/cron/decisionModel';
import { DeadlineReachedError, DecisionQuota } from '../src/cron/decisionQuota';

describe('DecisionQuota', () => {
  const stable = 'decision-model';
  const preview = 'decision-model-preview';

  it('lets either task use all slots and shares them across both models', async () => {
    const quota = new DecisionQuota({ concurrency: 2 });
    const deadline = Date.now() + 2_000;
    const first = await quota.acquire(stable, 100, deadline);
    const second = await quota.acquire(stable, 100, deadline);

    let started = false;
    const other = quota.acquire(preview, 100, deadline).then(release => {
      started = true;
      return release;
    });
    await Promise.resolve();
    assert.equal(started, false);
    first(100);
    (await other)(100);
    assert.equal(started, true);
    second(100);
  });

  it('returns unused estimated tokens to a queued request for the same model', async () => {
    const quota = new DecisionQuota({ concurrency: 2, tokensPerMinute: 6_000 });
    const deadline = Date.now() + 750;
    const first = await quota.acquire(stable, 70, deadline);
    const other = quota.acquire(stable, 40, deadline);

    first(45);
    (await other)(40);
  });

  it('paces starts even when concurrency and rolling token capacity are available', async () => {
    const quota = new DecisionQuota({ concurrency: 2, tokensPerMinute: 6_000 });
    const first = await quota.acquire(stable, 45, Date.now() + 750);
    first(45);
    await assert.rejects(quota.acquire(stable, 30, Date.now() + 100), DeadlineReachedError);
  });

  it('refreshes the token estimate while an analysis is waiting for quota', async () => {
    const quota = new DecisionQuota({ concurrency: 2, tokensPerMinute: 6_000 });
    const first = await quota.acquire(stable, 45, Date.now() + 750);
    let estimate = 30;
    const waiting = assert.rejects(quota.acquire(stable, () => estimate, Date.now() + 850), DeadlineReachedError);
    estimate = 60;
    first(45);
    await waiting;
  });

  it('enforces a process-wide request ceiling across models when configured', async () => {
    const quota = new DecisionQuota({ concurrency: 2, requestsPerSecond: 1 });
    const first = await quota.acquire(stable, 100, Date.now() + 1_000);
    await assert.rejects(quota.acquire(preview, 100, Date.now() + 100), DeadlineReachedError);
    first(100);
  });

  it('honors a model cooldown without blocking the other model', async () => {
    const quota = new DecisionQuota({ concurrency: 2 });
    quota.rateLimited(stable, 1_000);
    const blocked = assert.rejects(quota.acquire(stable, 100, Date.now() + 100), DeadlineReachedError);
    const ready = await quota.acquire(preview, 100, Date.now() + 750);
    ready(100);
    await blocked;
  });

  it('keeps a long request in the minute window after the second window rolls over', async () => {
    const quota = new DecisionQuota({ concurrency: 2, tokensPerMinute: 6_000 });
    const release = await quota.acquire(stable, 6_000, Date.now() + 750);
    release(6_000);
    await assert.rejects(quota.acquire(stable, 1, Date.now() + 1_150), DeadlineReachedError);
  });
});

describe('Decision client', () => {
  const setupDecisionApi = (reply: () => { statusCode: number; tokens: number }): (() => void) => {
    const https = require('https');
    const originalRequest = https.request;
    https.request = (_endpoint, _options, onResponse) => {
      const request = new EventEmitter();
      return Object.assign(request, {
        destroy: () => { },
        end: () => {
          const { statusCode, tokens } = reply();
          process.nextTick(() => {
            const response = Object.assign(new EventEmitter(), { statusCode, headers: {} });
            onResponse(response);
            response.emit('data', Buffer.from(JSON.stringify({ request_id: 'test', usage: { input_tokens: tokens } })));
            response.emit('end');
          });
        },
      });
    };
    return () => { https.request = originalRequest; };
  };

  it('uses the stable model for existing preview configurations', () => {
    assert.equal(resolveDecisionConfig({}).model, 'decision-model');
    assert.equal(resolveDecisionConfig({ model: 'decision-model-preview' }).model, 'decision-model');
  });

  it('uses separate calibrated profiles for the same request size', () => {
    assert.equal(estimateDecisionTokens('decision-model', 'issue', 19_000), 50_500);
    assert.equal(estimateDecisionTokens('decision-model', 'pullRequest', 19_000), 45_000);
  });

  it('keeps token corrections local to the affected request size', async () => {
    const estimates: number[] = [];
    let attempts = 0;
    class TestQuota extends DecisionQuota {
      async acquire(_model: string, tokens: number | (() => number)): Promise<() => void> {
        estimates.push(typeof tokens === 'number' ? tokens : tokens());
        return () => { };
      }
    }
    const restore = setupDecisionApi(() => ({ statusCode: 200, tokens: ++attempts === 1 ? 70_000 : 100 }));
    try {
      const config = resolveDecisionConfig({ apiKey: 'test', workspaceId: 'test' });
      const quota = new TestQuota({ concurrency: 1 });
      const decide = createDecisionClient(config, new URL(config.endpoint), quota, 'pullRequest');
      const deadline = Date.now() + 3_000;
      const long = { text: 'x'.repeat(22_000) };
      const short = { text: 'x'.repeat(10_000) };
      await decide(long, deadline, response => response);
      await decide(short, deadline, response => response);
      await decide(long, deadline, response => response);
      assert.equal(estimates[1], estimateDecisionTokens(config.model, 'pullRequest', Buffer.byteLength(JSON.stringify(short))));
      assert.ok(estimates[2] > estimates[0]);
      assert.ok(estimates[2] >= 70_000);
    } finally {
      restore();
    }
  });

  it('keeps 429 retries outside the PR failure budget', async () => {
    let attempts = 0;
    let throttles = 0;
    class TestQuota extends DecisionQuota {
      rateLimited(): void { throttles++; }
    }
    const restore = setupDecisionApi(() => ({ statusCode: ++attempts <= 4 ? 429 : 200, tokens: 100 }));
    try {
      const config = resolveDecisionConfig({ apiKey: 'test', workspaceId: 'test', requestAttempts: 1 });
      const quota = new TestQuota({ concurrency: 1 });
      const decide = createDecisionClient(config, new URL(config.endpoint), quota, 'pullRequest');
      const requestId = await decide({ model: config.model }, Date.now() + 3_000, response => response.request_id);
      assert.equal(requestId, 'test');
      assert.equal(attempts, 5);
      assert.equal(throttles, 4);
    } finally {
      restore();
    }
  });
});
