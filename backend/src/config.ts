export type AppConfig = {
  environment: 'test' | 'development';
  host: '127.0.0.1' | '0.0.0.0';
  port: number;
  pgHost: '127.0.0.1' | 'localhost' | 'db';
  pgPort: number;
  pgDatabase: string;
  pgUser: string;
  pgPassword: string | undefined;
  googleAudience: string | undefined;
};

function port(value: string | undefined, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid ${name}`);
  }
  return parsed;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const environment = env.TRIPI_ENV;
  if (environment !== 'test' && environment !== 'development') {
    throw new Error('TRIPI_ENV must be test or development; production configuration is not implemented');
  }
  const host = env.TRIPI_HOST ?? '127.0.0.1';
  const pgHost = env.TRIPI_PGHOST;
  const pgDatabase = env.TRIPI_PGDATABASE;
  const pgUser = env.TRIPI_PGUSER;
  const dockerTest = environment === 'test' && env.TRIPI_DOCKER_TEST === 'true';
  const googleAudience = env.TRIPI_GOOGLE_SERVER_CLIENT_ID || undefined;
  if (googleAudience !== undefined &&
    !/^[0-9]+-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(googleAudience)) {
    throw new Error('Invalid Google OAuth audience');
  }
  if (!((host === '127.0.0.1' && (pgHost === '127.0.0.1' || pgHost === 'localhost')) ||
    (dockerTest && host === '0.0.0.0' && pgHost === 'db'))) {
    throw new Error('Only loopback or explicit Docker test network is accepted');
  }
  const prefix = environment === 'test' ? 'tripi_test_' : 'tripi_dev_';
  if (!pgDatabase?.startsWith(prefix) || !pgUser || pgUser.trim() !== pgUser) {
    throw new Error('Database environment, name or user is invalid');
  }
  return {
    environment,
    host,
    port: port(env.TRIPI_PORT ?? '8080', 'TRIPI_PORT'),
    pgHost: pgHost as AppConfig['pgHost'],
    pgPort: port(env.TRIPI_PGPORT, 'TRIPI_PGPORT'),
    pgDatabase,
    pgUser,
    pgPassword: env.TRIPI_PGPASSWORD,
    googleAudience,
  };
}
