# N-06 local/test acceptance — 2026-10-26

**Kết luận: PARTIAL / chưa sẵn sàng cutover.** Các protocol và prototype dưới đây đã chạy bằng Fastify/Flutter với PostgreSQL 18 test, nhưng Firebase thật, email thật, Google thật, source write fence và rollback sau Node write chưa được chứng minh. Không deploy, không import dữ liệu thật, không commit/push. `main_firebase.dart` và migrations 001–007 không đổi.

## Triển khai và ranh giới tin cậy

| Hạng mục | Implementation | Chứng cứ local/test | Giới hạn |
|---|---|---|---|
| Email legacy | `http.ts` request/complete; migration 006 + 008; `legacy_mail.ts` | Backend PostgreSQL: TTL chính xác 900 giây, cooldown 60 giây, tối đa 5/email chuẩn hóa/15 phút và 20/IP/15 phút, cạnh tranh đồng thời, rotation, expiry, replay/consume đồng thời, UID không đổi | Chưa có email provider thật, key lifecycle/rotation, kiểm thử timing anti-enumeration production |
| Mail outbox | Transaction ghi SHA-256 token và outbox; worker lease/retry đọc chỉ sau commit. Token HMAC-SHA256 từ verification ID + secret injected, không plaintext trong DB/log. | Rollback không có mail; worker restart/stale lease, retry và suppress mail cũ PASS | Delivery at-least-once có thể gửi trùng cùng token nếu crash sau send; token chỉ dùng một lần. Cần vận hành/retention/key management. |
| Google legacy | `verifyGoogleIdToken` kiểm RS256, issuer, audience, exp/iat/nbf; `/v1/auth/legacy-google/complete` liên kết `sub` đã staging tới UID legacy | RSA fixture/JWKS mock + PostgreSQL + Flutter adapter thật: email trùng nhưng `sub` khác không liên kết | Chưa có trusted JWKS production, cache/rotation; tài khoản Google mới và multi-provider policy chưa chốt |
| Guest→Existing | Guest bearer + mật khẩu target trong một transaction; khóa session/accounts/groups; phát hiện overlap trước mutation; chuyển ownership/membership/Member link, bỏ quota slot; random recovery key chỉ lưu hash | Backend HTTP/PostgreSQL: PAID/IDs/slots/overlap/rollback/race. Flutter adapter thật: no-overlap/recovery/conflict/wrong password. | Target Google proof chưa nối; Flutter test UI giữ recovery key trong RAM, chưa an toàn sau app kill |
| Import | `legacy_import.ts`, manifest/checksum JSON fixture, dry-run, validate, fail-closed quarantine, transaction, `migration_map` idempotency, reconciliation | PostgreSQL: UID Unicode/ký tự đặc biệt, amount > `Number.MAX_SAFE_INTEGER`, participant order, deleted Member + PAID, pending/balance, slot/access/invite, checksum/UID collision/tamper | Chỉ fixture synthetic; chưa có Firebase export adapter, inventory thật hoặc secure provenance mapping |
| Node migration UX | `NodeMigrationScreen` chỉ từ `main_node_test.dart`; email, token, password, Google fixture, transfer/recovery/conflict | Widget mock entrypoint; Flutter adapter kết nối backend thật cho email/Google/transfer. Full Flutter 383/383 PASS. | Chưa phải UI↔backend end-to-end trên device; chưa có secure recovery-key persistence hoặc native deep link |
| Cutover rehearsal | `cutover_rehearsal.integration.test.ts` với fake source fence, checksum snapshot, import/reconcile, Node test cohort write | Source fake không nhận ghi sau fence; sau first Node write, flag-only rollback bị chặn | Không phải Firebase write fence/backup thật. Delta back-transfer/forward-fix production, RPO/RTO, off-host backup chưa có. |

### Email policy đã phê duyệt

- `legacy_email_cooldowns.email_key_hash` và `auth_rate_limits` dùng PostgreSQL atomic upsert; cooldown bị chặn nhưng vẫn trả generic HTTP 202. Không tồn tại và account pending hợp lệ cùng status/body. Rate limit 429 áp dụng theo địa chỉ/IP cho cả email không tồn tại.
- Mỗi issuance vô hiệu hóa token chưa dùng trước khi thêm token mới trong cùng transaction. DB lưu `token_hash`, không lưu plaintext; outbox chỉ lưu verification ID và email nhận.
- Worker phát token chỉ sau commit; token cũ chưa gửi bị suppress. Verify dùng `expires_at > now()`; đúng mốc 15 phút bị từ chối. Concurrent consume khóa account rồi token, đúng một lần thành công.
- `legacy-email/complete` cài Argon2id, kích hoạt UID cũ, revoke session cũ và cấp Node session. Mật khẩu Firebase cũ không được đọc/chuyển.

### Fixture import và reconciliation

`backend/test/fixtures/legacy-import.v1.json` có `schemaVersion`, `source=synthetic-firebase`, manifest ID, SHA-256 checksum của records, accounts và group nested. Chỉ nguồn này được tool hiện tại chấp nhận. `planLegacyFixture` kiểm checksum, UID/membership/member/ownership, VND bigint, expense split, PAID/PENDING và invite; bản ghi lỗi vào quarantine. Khi quarantine khác rỗng, **không ghi gì**. `importLegacyFixture` dùng một transaction và `migration_map`; cùng manifest rerun là no-op, checksum khác từ chối. `reconcileLegacyFixture` so group/revision, access, Member link, participant order/amount, balance, PAID snapshots, PENDING, quota và invite. Đây chưa phải chứng cứ có thể import Firebase export thật.

### Rehearsal và rollback

Source giả được snapshot, checksum, fenced trước khi import; Node chỉ mở sau reconcile. Mutation Node đầu tiên tạo delta không có ở source; test từ chối bật source trở lại bằng flag đơn thuần. Rehearsal giữ source giả, không xóa. Muốn rollback trên dữ liệu thật phải có delta reconciliation/back-transfer được chứng minh hoặc forward-fix. Không có hai write authorities trong test; chưa thể khẳng định điều này với Firebase thật.

## Verification

- PostgreSQL 18 Docker, database `tripi_test_n06_cont_20261026` chỉ chứa dữ liệu giả. Migration 001–008 áp dụng trên DB rỗng; migration runner concurrent/checksum/rerun PASS. Migration 008 là mới; 001–007 không sửa.
- Backend: Node.js 24 `npm test` **104/104 PASS**, gồm 21 accounting golden vectors, HTTP/PostgreSQL auth/business/security/concurrency/SSE/backup/migration/N-06.
- Flutter: `flutter analyze` **0 issues**. `TRIPI_NODE_TEST_URL=... TRIPI_NODE_N06_TEST_URL=... flutter test --reporter compact` **383/383 PASS**. N-06 Flutter adapter thật qua loopback test harness; widget UX dùng fake transport. Harness ở `backend/test/support`, không được copy vào production Docker runtime (`dist/src` only).
- Test harness không gửi email, không gọi Google/Firebase; chỉ fake mailbox/JWKS và HTTP loopback. Backend server mặc định không có mail key/JWKS injected sẽ fail closed 503 cho hai luồng legacy.

## Quyết định còn mở / blocker trước production

1. Email provider, secret storage/rotation, retention/cleanup, mất quyền email; đánh giá timing side-channel và anti-abuse sau reverse proxy.
2. Trusted Google JWKS source/rotation, Google account mới và policy liên kết nhiều provider; mapping legacy `sub→UID` phải có provenance đáng tin.
3. Firebase export/import thực, collision review, source write fence, identity migration cohort; không thể coi fixture là data migration acceptance.
4. Recovery key Guest transfer phải giữ an toàn qua app kill; target Google proof và UI/device acceptance.
   Guard hiện tại ở `NodeUiController` chặn đổi identity khi Guest Home chưa tải hoặc có nhóm. Đây là lớp bảo vệ UI test, **chưa phải ràng buộc server**: các endpoint hoàn tất legacy email/Google không nhận Guest principal để chứng minh không bỏ lại dữ liệu của Guest hiện tại. Trước production cần chốt protocol chuyển identity có kiểm chứng phía server; không dùng guard UI làm bằng chứng an toàn dữ liệu.
5. Backup off-host/RPO/RTO và rollback sau first Node write (delta reconciliation/forward-fix). Không chuyển feature flag về Firebase nếu Node đã ghi.
6. Native deep-link/Keychain/Keystore và test trên thiết bị; không được suy từ widget/backend suite.

**N-06 dừng tại đây để review; không mở N-07 hoặc cutover.**
