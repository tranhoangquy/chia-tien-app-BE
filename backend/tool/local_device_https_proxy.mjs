import { readFileSync } from 'node:fs';
import https from 'node:https';
import http from 'node:http';
import { pipeline } from 'node:stream';

const host = process.env.TRIPI_DEVICE_LAN_IP;
const allowedClient = process.env.TRIPI_DEVICE_ALLOWED_CLIENT_IP;
const keyPath = process.env.TRIPI_DEVICE_TLS_KEY;
const certPath = process.env.TRIPI_DEVICE_TLS_CERT;
const port = 18443;
if (!host || !keyPath || !certPath || !allowedClient ||
    !/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(allowedClient) ||
    !/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(host)) {
  throw new Error('Private LAN IP, allowed client IP and local TLS files are required');
}

const server = https.createServer({
  key: readFileSync(keyPath),
  cert: readFileSync(certPath),
}, (request, response) => {
  if (request.socket.remoteAddress !== allowedClient) {
    response.writeHead(403);
    response.end();
    return;
  }
  // Deliberately omit URLs, headers and bodies: invite codes and credentials
  // may appear there. Status-only diagnostics distinguish LAN/TLS/API failures.
  const upstream = http.request({
    hostname: '127.0.0.1',
    port: 18088,
    method: request.method,
    path: request.url,
    headers: { ...request.headers, host: '127.0.0.1:18088' },
  }, (upstreamResponse) => {
    console.log(`Local device API response: ${upstreamResponse.statusCode}`);
    response.writeHead(upstreamResponse.statusCode ?? 502,
        upstreamResponse.headers);
    pipeline(upstreamResponse, response, () => {});
  });
  upstream.on('error', () => {
    console.error('Local device upstream unavailable');
    if (!response.headersSent) response.writeHead(502);
    response.end();
  });
  pipeline(request, upstream, () => {});
});

server.on('tlsClientError', (error) => {
  console.error(`Local device TLS handshake failed: ${error.code ?? 'unknown'}`);
});

server.listen(port, host, () => {
  console.log(`Tripi local HTTPS test proxy listening on ${host}:${port}`);
});
