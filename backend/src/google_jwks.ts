import type { JsonWebKey } from 'node:crypto';
import type { GoogleTrust } from './google_identity.js';

// Fixed Google endpoint: neither a request nor an environment variable may
// substitute an attacker-controlled signing-key source.
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
type TrustedKey = JsonWebKey & { kid: string };
type FetchJwks = (url: string, init: RequestInit) => Promise<Response>;

export class GoogleJwksCache {
  private currentKeys: TrustedKey[] = [];
  private expiresAt = 0;
  private inFlight: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  readonly trust: GoogleTrust;

  constructor(
    audience: string,
    private readonly fetchJwks: FetchJwks = fetch,
    private readonly now: () => number = Date.now,
  ) {
    if (!/^[0-9]+-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(audience)) {
      throw new Error('Invalid Google OAuth audience');
    }
    const cache = this;
    this.trust = {
      audiences: new Set([audience]),
      get keys() {
        // A failed refresh must never make expired signing keys valid forever.
        return cache.now() < cache.expiresAt ? cache.currentKeys : [];
      },
    };
  }

  async refresh(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.fetchAndValidate();
    try {
      await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }

  private async fetchAndValidate(): Promise<void> {
    const response = await this.fetchJwks(GOOGLE_JWKS_URL, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: { accept: 'application/json' },
    });
    if (!response.ok) throw new Error('Google signing keys unavailable');
    const document: unknown = await response.json();
    if (!document || typeof document !== 'object' || !('keys' in document) ||
      !Array.isArray(document.keys) || document.keys.length < 1 || document.keys.length > 20) {
      throw new Error('Invalid Google signing keys');
    }
    const keys: TrustedKey[] = [];
    const kids = new Set<string>();
    for (const candidate of document.keys) {
      if (!candidate || typeof candidate !== 'object' ||
        candidate.kty !== 'RSA' || candidate.use !== 'sig' ||
        typeof candidate.kid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(candidate.kid) ||
        typeof candidate.n !== 'string' || !/^[A-Za-z0-9_-]+$/.test(candidate.n) ||
        typeof candidate.e !== 'string' || !/^[A-Za-z0-9_-]+$/.test(candidate.e) ||
        kids.has(candidate.kid)) {
        throw new Error('Invalid Google signing keys');
      }
      kids.add(candidate.kid);
      keys.push(candidate as TrustedKey);
    }
    const cacheControl = response.headers.get('cache-control') ?? '';
    const maxAge = /(?:^|,)\s*max-age=(\d+)/i.exec(cacheControl);
    const seconds = maxAge ? Number(maxAge[1]) : 300;
    const boundedSeconds = Number.isSafeInteger(seconds)
      ? Math.max(0, Math.min(seconds, 3600)) : 300;
    this.currentKeys = keys;
    this.expiresAt = this.now() + boundedSeconds * 1000;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.refresh().catch(() => { /* Existing keys expire closed. */ });
    }, 30_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
