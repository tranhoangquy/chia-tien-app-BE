import { readConfig } from './config.js';
import { createPool } from './database.js';
import { buildApp } from './http.js';
import { GoogleJwksCache } from './google_jwks.js';

const config = readConfig();
const db = createPool(config);
const googleKeys = config.googleAudience
  ? new GoogleJwksCache(config.googleAudience) : null;
if (googleKeys) {
  // Keep the rest of the API available during a Google network outage;
  // Google routes fail closed until a trusted key snapshot is loaded.
  await googleKeys.refresh().catch(() => {});
  googleKeys.start();
}
const app = buildApp(config, db, undefined, googleKeys?.trust);
let stopping = false;

async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await app.close();
  googleKeys?.stop();
  await db.end();
}

process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });

try {
  await app.listen({ host: config.host, port: config.port });
  process.stdout.write(`Tripi N-03 listening on ${config.host}:${config.port}\n`);
} catch {
  await shutdown();
  process.stderr.write('Tripi N-03 failed to start.\n');
  process.exitCode = 1;
}
