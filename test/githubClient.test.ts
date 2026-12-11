import assert from 'assert';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { githubClient } from '../src/cron/githubClient';

describe('Paced GitHub requests', function () {
  this.timeout(10000);
  let directory: string;
  const originalFetch = globalThis.fetch;
  const originalDirectory = process.env.OPENDIGGER_GITHUB_RATE_DIR;
  const originalFile = process.env.OPENDIGGER_SHARED_INTERVAL_FILE;
  const originalDelay = process.env.OPENDIGGER_SHARED_INTERVAL_MS;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'open-digger-rate-'));
    process.env.OPENDIGGER_GITHUB_RATE_DIR = directory;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (originalDirectory === undefined) delete process.env.OPENDIGGER_GITHUB_RATE_DIR;
    else process.env.OPENDIGGER_GITHUB_RATE_DIR = originalDirectory;
    if (originalFile === undefined) delete process.env.OPENDIGGER_SHARED_INTERVAL_FILE;
    else process.env.OPENDIGGER_SHARED_INTERVAL_FILE = originalFile;
    if (originalDelay === undefined) delete process.env.OPENDIGGER_SHARED_INTERVAL_MS;
    else process.env.OPENDIGGER_SHARED_INTERVAL_MS = originalDelay;
    await rm(directory, { recursive: true, force: true });
  });

  it('uses the current external budget when a token is shared', async () => {
    const file = join(directory, 'budget.json');
    process.env.OPENDIGGER_SHARED_INTERVAL_FILE = file;
    process.env.OPENDIGGER_SHARED_INTERVAL_MS = '800';
    const starts: number[] = [];
    globalThis.fetch = async () => {
      starts.push(Date.now());
      return new Response(null, { status: 204 });
    };
    const client = githubClient('shared', 'test', true);
    for (const intervalMs of [800, 1200]) {
      await writeFile(file, JSON.stringify({ intervalMs, validUntil: Date.now() + 10000 }));
      await client.request('GET /user');
    }
    assert.ok(starts[1] - starts[0] >= 1150);
  });

  it('charges concurrent REST, GraphQL, retries and redirects to one durable budget', async () => {
    const starts: number[] = [];
    let rest = 0;
    let graphql = 0;
    globalThis.fetch = async url => {
      starts.push(Date.now());
      if (String(url).endsWith('/graphql')) {
        if (!graphql++) throw new TypeError('fetch failed');
      } else if (!rest++) {
        return new Response(null, { status: 301, headers: { location: '/users/renamed' } });
      }
      return new Response(JSON.stringify({ data: { viewer: { login: 'test' } } }), {
        headers: { 'content-type': 'application/json' },
      });
    };
    await Promise.all([
      githubClient('fake-credential', 'test').request('GET /users/test'),
      githubClient('fake-credential', 'test').graphql('query { viewer { login } }'),
    ]);
    assert.strictEqual(starts.length, 4);
    // Allow for file and scheduler latency between reserving and sending.
    assert.ok(starts[3] - starts[0] >= 2350);
    const files = await readdir(directory);
    assert.strictEqual(files.length, 1);
    const state = JSON.parse(await readFile(join(directory, files[0]), 'utf8'));
    assert.strictEqual(state.requests, 4);
    assert.ok(state.nextAt >= starts[3] + 750);
  });

  it('does not follow a redirect off the GitHub API or retry a write', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      if (calls === 1) return new Response(null, { status: 302, headers: { location: 'https://example.org/' } });
      throw new TypeError('fetch failed');
    };
    await assert.rejects(githubClient('first', 'test').request('GET /user'), /Unexpected GitHub redirect/);
    await assert.rejects(githubClient('second', 'test').request('POST /test'), /fetch failed/);
    assert.strictEqual(calls, 2);
  });
});
