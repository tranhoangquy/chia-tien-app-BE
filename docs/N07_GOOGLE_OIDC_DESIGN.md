# N-07 Google OIDC and email identity — local/test design

Status: partial implementation. No Google Cloud/Firebase access or real Google credential was used. Do not interpret fixture tests as Google end-to-end acceptance.

## Client and trust boundary

| Option | Android/iOS fit | Decision for N-07 |
|---|---|---|
| Native Google Sign-In SDK | Platform client IDs; SDK obtains Google ID token, app sends it to Node over TLS. Backend verifies signature, issuer, audience, expiry, subject and bound nonce where supplied. Existing Flutter `google_sign_in` package is present but currently wired to Firebase, so it needs a new Node adapter. | Preferred client route; not yet wired to Node UI. |
| System browser Authorization Code + PKCE | Public native client with OS callback and state/nonce/PKCE; backend must exchange the code with Google and validate the resulting ID token. Requires approved redirect/client configuration. | Valid alternative when platform registration is approved; not enabled in local fixture tests. |
| WebView/implicit flow/client secret in app | Weak callback/session isolation or exposes a secret. | Rejected. |

The invite scheme `splitvibe://join` must remain reserved for invites. Any OAuth callback must use a distinct, registered callback URI, validate state and nonce, reject duplicate callbacks, and never treat an invite URI as an OAuth result. Client-provided email/name/avatar are not authoritative. Backend `google_identity.ts` currently verifies signed fixture ID tokens against injected keys; `server.ts` injects no keys, so runtime Google verification is unavailable. Real JWKS fetch/cache/rotation and real platform client IDs are unimplemented and require separate approval for Google network access.

## Existing schema and identity rules

`001_initial_schema.sql` already contains `account_credentials(provider, provider_subject)` with `UNIQUE (provider, provider_subject)` and `PRIMARY KEY (account_uid, provider)`. This is a separate provider mapping and meets the Google `sub` uniqueness requirement without changing migrations 001–009. `accounts.email_key` is unique and uses trim/lowercase normalization in the HTTP layer; do not apply Gmail dot or plus-tag rewriting. Migration 010 adds pending email registration and one-time OIDC challenge tables without changing migrations 001–009.

Mapping decision: verified `sub` already mapped → same Tripi UID; new `sub` + unused verified email → new UID; new `sub` + email already reserved → refuse account creation and require authenticated target-account linking; unverified Google email → refuse account creation. Linking must be a separate authenticated operation and never be inferred from email. If Guest has group identity, ordinary Google login must not switch its session. Trusted Guest→target transfer remains separate, requires proof of both principals, checks all group IDs before mutation, and rejects overlap atomically with Guest session unchanged. No Member claim by email/name.

## Email registration implementation and remaining gap

`POST /v1/auth/register` now preserves the Guest UID/session while pending, reserves normalized email in PostgreSQL, and returns generic 202. A hashed 15-minute token and transactional fake-mail outbox are committed together; the 60-second cooldown, 5/email/15-minute and 20/IP/15-minute policy is enforced server-side. `POST /v1/auth/register/complete` consumes the one-time token, activates the same UID, and rotates/revokes the Guest session. Existing legacy accounts are reserved as `legacy_unverified` rather than falsely marked verified.

The Flutter Node test UI has a request/complete screen and secure session handoff. Production mail delivery and a complete safe recovery UX for already-reserved/pending email are not implemented. The normal Node server does not inject a mail key/sender, so registration fails closed outside the local fake-mail harness. Do not call the feature production-ready.

## Threats and negative tests

- Forged/expired/wrong issuer/wrong audience ID token, missing/wrong nonce, unknown/ambiguous JWKS key: deny before DB mutation.
- Reused callback or concurrent first login: unique `(provider, subject)` and transactional serialization; no duplicate accounts or sessions for an unauthorized target.
- Google email collision or email change with stable `sub`: only `sub` determines identity; no email-based merge.
- Guest data and same-group overlap: no ordinary identity switch, no partial transfer, no target session on conflict.
- Logs/errors: no raw token, password, recovery key, nonce or authorization header. Fixture issuer/keys cannot be accepted by production runtime.

Local/test HTTP now provides session-bound OIDC challenge, signed fixture-token completion, new-account creation only for unclaimed verified email, mapped-sub login, and separately authenticated registered-account linking. Ordinary Google login still refuses Guest group data. Separate transfer/recovery endpoints use migration 011 hash-only, short-lived challenges and call the same `executeTrustedTransfer` / `recoverTrustedTransfer` engine as password after server-side Google `sub` mapping; recovery needs fresh OIDC proof plus the completed transfer's recovery key. The local PostgreSQL/security matrix is recorded in `BACKEND_N07_PROGRESS.md`.

Real JWKS fetch/cache/rotation, Flutter Google-to-Node adapter, real Google E2E, platform callback registration and production mail remain **BLOCKED/NOT IMPLEMENTED**. Fixture tests are not proof of Google production readiness or Node UI parity.
