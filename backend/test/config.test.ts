import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readConfig } from '../src/config.js';

const base = {
  TRIPI_ENV: 'test', TRIPI_PGHOST: '127.0.0.1', TRIPI_PGPORT: '55431',
  TRIPI_PGDATABASE: 'tripi_test_n01', TRIPI_PGUSER: 'tripi_n01_app',
};

test('N-01 config fails closed for production, remote host and wrong database', () => {
  assert.throws(() => readConfig({ ...base, TRIPI_ENV: 'production' }));
  assert.throws(() => readConfig({ ...base, TRIPI_PGHOST: 'example.com' }));
  assert.throws(() => readConfig({ ...base, TRIPI_PGDATABASE: 'tripi_prod' }));
  assert.throws(() => readConfig({ ...base, TRIPI_HOST: '0.0.0.0' }));
  assert.throws(() => readConfig({ ...base, TRIPI_PGUSER: '' }));
  assert.equal(readConfig(base).pgDatabase, 'tripi_test_n01');
});

test('N-03 Docker network requires explicit test-only mode', () => {
  const docker = { ...base, TRIPI_HOST: '0.0.0.0', TRIPI_PGHOST: 'db', TRIPI_DOCKER_TEST: 'true' };
  assert.equal(readConfig(docker).pgHost, 'db');
  assert.throws(() => readConfig({ ...docker, TRIPI_DOCKER_TEST: 'false' }));
  assert.throws(() => readConfig({ ...docker, TRIPI_ENV: 'development' }));
  assert.throws(() => readConfig({ ...docker, TRIPI_PGHOST: 'example.com' }));
  assert.throws(() => readConfig({ ...docker, TRIPI_PGDATABASE: 'tripi_prod_main' }));
});

test('Google OAuth audience is opt-in and rejects malformed configuration', () => {
  assert.equal(readConfig(base).googleAudience, undefined);
  assert.equal(readConfig({ ...base, TRIPI_GOOGLE_SERVER_CLIENT_ID: '' }).googleAudience, undefined);
  assert.equal(readConfig({ ...base,
    TRIPI_GOOGLE_SERVER_CLIENT_ID: '123456-testclient.apps.googleusercontent.com',
  }).googleAudience, '123456-testclient.apps.googleusercontent.com');
  assert.throws(() => readConfig({ ...base,
    TRIPI_GOOGLE_SERVER_CLIENT_ID: 'https://attacker.example/certs',
  }), /Invalid Google OAuth audience/);
});
