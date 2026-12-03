import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';

test('non-test Fastify logger never writes an invite URL token or credential', async () => {
  const probe = `
    import {readConfig} from './dist/src/config.js';
    import {createPool} from './dist/src/database.js';
    import {buildApp} from './dist/src/http.js';
    const config=readConfig();
    const db=createPool(config);
    const app=buildApp({...config,environment:'development'},db);
    const address=await app.listen({host:'127.0.0.1',port:0});
    process.stdout.write('N07_READY '+address+'\\n');
    process.once('SIGTERM',async()=>{await app.close();await db.end();});
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', probe],
    { cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  try {
    let address: string | undefined;
    for (let i = 0; i < 100 && !address; i++) {
      address = /N07_READY (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
      if (!address) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(address, `logger probe failed to start: ${stderr.slice(0, 200)}`);
    const inviteMarker = 'TEST1234';
    const credentialMarker = 'N07-FAKE-PASSWORD-DO-NOT-LOG';
    const resetMarker = 'N07-FAKE-RESET-TOKEN-DO-NOT-LOG';
    const refreshMarker = 'N07-FAKE-REFRESH-TOKEN-DO-NOT-LOG';
    const googleMarker = 'N07-FAKE-GOOGLE-ID-TOKEN-DO-NOT-LOG';
    const stateMarker = 'N07-FAKE-OIDC-STATE-DO-NOT-LOG';
    const nonceMarker = 'N07-FAKE-OIDC-NONCE-DO-NOT-LOG';
    const transferMarker = 'N07-FAKE-RECOVERY-KEY-DO-NOT-LOG';
    const response = await fetch(`${address}/v1/invites/${inviteMarker}`);
    assert.equal(response.status, 410);
    assert.equal((await response.text()).includes(inviteMarker), false);
    const login = await fetch(`${address}/v1/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json',
        authorization: 'Bearer not-a-real-session' },
      body: JSON.stringify({ email: 'n07@example.test', password: credentialMarker }),
    });
    assert.equal((await login.text()).includes(credentialMarker), false);
    const reset = await fetch(`${address}/v1/auth/password-reset/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: resetMarker, newPassword: credentialMarker }),
    });
    assert.equal((await reset.text()).includes(resetMarker), false);
    const refresh = await fetch(`${address}/v1/auth/refresh`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: refreshMarker }),
    });
    assert.equal((await refresh.text()).includes(refreshMarker), false);
    const oidc = await fetch(`${address}/v1/auth/google/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json',
        authorization: 'Bearer not-a-real-session' },
      body: JSON.stringify({ idToken: googleMarker, state: stateMarker, nonce: nonceMarker }),
    });
    const oidcResponse = await oidc.text();
    for (const marker of [googleMarker, stateMarker, nonceMarker]) {
      assert.equal(oidcResponse.includes(marker), false);
    }
    const transfer = await fetch(`${address}/v1/auth/google/transfer`, {
      method: 'POST', headers: { 'content-type': 'application/json',
        authorization: 'Bearer not-a-real-session' },
      body: JSON.stringify({ transferKey: transferMarker, idToken: googleMarker,
        state: stateMarker, nonce: nonceMarker }),
    });
    assert.equal((await transfer.text()).includes(transferMarker), false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(output.includes(inviteMarker), false, 'raw invite token leaked into log');
    assert.equal(output.includes(credentialMarker), false, 'password leaked into log');
    assert.equal(output.includes(resetMarker), false, 'reset token leaked into log');
    assert.equal(output.includes(refreshMarker), false, 'refresh token leaked into log');
    for (const marker of [googleMarker, stateMarker, nonceMarker, transferMarker]) {
      assert.equal(output.includes(marker), false, 'OIDC secret leaked into log');
    }
    assert.match(output, /\[redacted\]/);
  } finally {
    child.kill('SIGTERM');
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
  }
});
