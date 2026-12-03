# Node.js backend boundary

N-01 implements local/test-only `server.ts`, `http.ts` auth/health/profile
routes, `database.ts` PostgreSQL runtime and readiness, `security.ts` Argon2id
and opaque sessions, and `authorization.ts` policy queries. No Dart runtime is
used. N-02 adds business APIs and independently ports golden accounting vectors;
N-03 adds transactional outbox, group-scoped SSE, local metrics and recovery
tests. Production is still rejected; the only non-loopback bind is an explicit
test-only Docker network configuration. See docs/BACKEND_N03_RUNBOOK.md.
