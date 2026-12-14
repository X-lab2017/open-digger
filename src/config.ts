import { merge } from 'lodash';

let inited = false;

let config = {
  general: {
    owner: 'X-lab2017',
    repo: 'OpenDigger',
    baseUrl: 'http://open-digger.opensource-service.cn/',
  },
  db: {
    clickhouse: {
      url: process.env.CLICKHOUSE_URL ?? 'http://localhost:8123',
      username: process.env.CLICKHOUSE_USERNAME ?? '',
      password: process.env.CLICKHOUSE_PASSWORD ?? '',
      database: process.env.CLICKHOUSE_DATABASE ?? 'opensource',
      request_timeout: Number(process.env.CLICKHOUSE_REQUEST_TIMEOUT ?? 30_000),
      ...(process.env.CLICKHOUSE_HTTP_PROGRESS_INTERVAL_MS && {
        clickhouse_settings: {
          send_progress_in_http_headers: 1 as const,
          http_headers_progress_interval_ms: process.env.CLICKHOUSE_HTTP_PROGRESS_INTERVAL_MS,
        },
      }),
    },
    neo4j: {
      url: process.env.NEO4J_URL ?? 'neo4j://localhost',
    },
    postgres: {
      // PostgreSQL connection string for the packages database (ecosyste.ms style)
      url: process.env.POSTGRES_URL ?? '',
    }
  },
  oss: {
    ali: {
      region: '',
      accessKeyId: '',
      accessKeySecret: '',
      bucket: '',
    }
  },
  ci: {
    token: process.env.GITHUB_TOKEN,
  },
  export: {
    path: '',
    needInit: true,
  },
  github: {
    tokens: [],
    appPrivateKeyPath: '',
    appId: 0,
  },
  gitlab: {
    token: '',
    apiUrl: '',
    graphqlApiUrl: '',
    /** GraphQL 请求超时时间（毫秒），默认 120 秒，用于避免频繁 timeout */
    graphqlTimeout: 120000,
  },
  atomgit: {
    dataPath: '',
  },
  google: {
    map: {
      key: '',
    },
  },
  task: {
    enable: [],
    immediate: [],
    configs: {} as any,
  },
};

export default async () => {
  if (!inited) {
    try {
      // @ts-ignore
      await import('./localConfig').then(localConfig => {
        config = merge(config, localConfig.default);
      });
    } catch { }
  }
  return config;
}
