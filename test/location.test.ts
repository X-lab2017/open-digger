import assert from 'assert';
import { EventEmitter } from 'events';
import { Readable } from 'stream';
import type { Task } from '../src/cron';
import { normalizeLocation, normalizedLocationSql } from '../src/location';

const geocode: Task = require('../src/cron/tasks/updateLocation');
const users: Task = require('../src/cron/tasks/updateGithubUsers');
const config = require('../src/config');
const db = require('../src/db/clickhouse');
const github = require('../src/cron/githubClient');
const https = require('https');

describe('Location keys', () => {
  const { query, insertRecords } = db;
  const { githubClient, writeBatch } = github;
  const getConfig = config.default;
  const get = https.get;

  afterEach(() => {
    Object.assign(db, { query, insertRecords });
    Object.assign(github, { githubClient, writeBatch });
    config.default = getConfig;
    https.get = get;
  });

  it('strips leading ASCII controls without changing ordinary cache keys', () => {
    for (const code of [...Array(32).keys(), 127]) {
      assert.strictEqual(normalizeLocation(' ' + String.fromCharCode(code) + ' \b東京 A+B'), '東京 A+B');
    }
    for (const value of [undefined, null, '', '  ', '\0\b \t']) assert.strictEqual(normalizeLocation(value), '');
    for (const name of ['São Paulo', ' A  B ', 'A\tB', '西安']) assert.strictEqual(normalizeLocation(name), name);
  });

  it('normalizes GitHub profile locations before writing them', async () => {
    config.default = async () => ({ task: { configs: { updateGithubUsers: { tokens: ['test'], updateBatchSize: 1 } } } });
    db.query = async () => [['42', 'test']];
    github.githubClient = () => ({
      graphql: async () => ({ user: {
        location: '\bParis', createdAt: '2020-01-01T00:00:00Z', socialAccounts: { nodes: [] },
      } }),
    });
    const written: any[] = [];
    github.writeBatch = async (_table: string, items: any[]) => written.push(...items);
    await users.callback('manual');
    assert.deepStrictEqual(written.map(item => item.location), ['Paris']);
  });

  it('uses the same key for candidate selection, the request and the parsed result', async () => {
    config.default = async () => ({ google: { map: { key: 'test' } } });
    db.query = async (sql: string) => {
      if (sql.includes('CREATE TABLE')) return [];
      assert.ok(sql.includes(`SELECT DISTINCT ${normalizedLocationSql('location')} AS clean_location`));
      assert.match(sql, /clean_location != ''\s+AND clean_location NOT IN .*location_info.*\s+LIMIT 10/);
      return [['\bA+B & 東京'], ['A+B & 東京'], ['\x7f '], ['\tUnknown']];
    };
    const requested: string[] = [];
    https.get = (url: URL, _options: unknown, reply: Function) => {
      const address = url.searchParams.get('address')!;
      requested.push(address);
      const body = address === 'Unknown' ? { status: 'ZERO_RESULTS' } : {
        status: 'OK',
        results: [{
          address_components: [{ types: ['locality'], long_name: '\b東京' }],
          geometry: { location: { lat: 1, lng: 2 } },
        }],
      };
      reply(Object.assign(Readable.from([JSON.stringify(body)]), { statusCode: 200 }));
      return new EventEmitter();
    };
    const written: any[] = [];
    db.insertRecords = async (items: any[]) => written.push(...items);
    await geocode.callback('manual');
    assert.deepStrictEqual(requested, ['A+B & 東京', 'Unknown']);
    assert.deepStrictEqual(written, [
      { location: 'A+B & 東京', status: 'normal', latitude: 1, longitude: 2, locality: '東京' },
      { location: 'Unknown', status: 'invalid' },
    ]);
  });
});
