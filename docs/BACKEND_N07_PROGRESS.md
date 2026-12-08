# N-07 controlled test progress — 2026-10-27

## Current Status — 2026-12-08 (authoritative)

| Area | Latest source evidence | Remaining acceptance gate |
| --- | --- | --- |
| `hasPassword` Account projection | `publicAccount` derives the boolean from the password-provider credential; Guest returns `false`, registration `true`; OpenAPI requires the boolean. TypeScript typecheck PASS on the current source. | New PostgreSQL HTTP assertions for Guest, password, Google-only, mixed-provider, `GET/PATCH /v1/me`, login, transfer/recovery and direct password authorization have not run because Node 24/Docker test runtime is unavailable. |
| Backend regression | Current `npm run test:unit` built the source and passed 28/28, including 21 fixture consistency vectors, under installed Node 20.17.0. Older 131/131 and 132/132 runs predate this source. | Full Node 24/PostgreSQL 18 suite on final source is not verified. Do not count historical integration results as current PASS. |
| Local runtime | Docker Desktop process is running, but `docker info` cannot connect to `unix:///Users/quyth/.docker/run/docker.sock`. Local installed NVM runtimes are v16/v18/v20/v22, not v24. A shared PostgreSQL 18.4 server responds on loopback; it was not modified. | Restore Docker Engine access to the existing test Compose image or provide an approved Node 24 + isolated PostgreSQL test runtime. No image/package download, Docker reset, shared DB mutation or credential change was attempted. |
| Security | Static review finds authenticated account projection and a direct password route that requires the current password; no credential material is serialized by `publicAccount`. Regression assertions were added. | Direct HTTP IDOR, rate limit, session, transfer, CAS, SSE and log-capture matrix on current source is unverified; P0/P1 absence is not certified. |
| Flutter integration | Current FE targeted identity/feedback 70/70 PASS and analyze PASS; 539/539 full Flutter was the preceding source checkpoint. | Current-source full fixture-backed Flutter suite and native UAT are not verified; FE workspace host has 466 MiB free. |

### `hasPassword` verification matrix

| Case | Source / test assertion | Current result |
| --- | --- | --- |
| Guest | Guest bootstrap projects `false`; `http.integration.test.ts` asserts response | Typecheck PASS; PostgreSQL test pending |
| Password-only | Register and login project `true`; `http.integration.test.ts` asserts login and `PATCH /v1/me` | Typecheck PASS; PostgreSQL test pending |
| Google-only | `publicAccount` credential query returns `false`; `google_http.integration.test.ts` asserts login, transfer and recovery | Typecheck PASS; PostgreSQL test pending |
| Google + password | Google-link fixture now has a password-provider row; same test asserts `true` on linked account login | Typecheck PASS; PostgreSQL test pending |
| `GET/PATCH /v1/me` and account switch | Both endpoints use `publicAccount`; Flutter model rejects missing/non-boolean values and new Guest state clears the old flag | FE targeted PASS; BE HTTP pending |
| No credential disclosure or default password | Projection includes only boolean; Google-only direct `PUT /v1/auth/password` test expects 401 `invalid_credentials` and unchanged credential rows | Source-reviewed/test added; BE HTTP pending |

No password was added to Google-only accounts. `hasPassword` is capability metadata, not a password value. Existing identity and accounting rules remain unchanged.
At handoff, `git diff --check` passes in both FE and BE repositories; FE
`flutter analyze` passes. The new PostgreSQL HTTP assertions are compiled but
not runtime-verified.

### Current impact and rollback

The approved source/contract change is limited to `backend/src/http.ts` and
`backend/openapi.yaml`; this closure adds assertions in
`backend/test/google_http.integration.test.ts`,
`backend/test/http.integration.test.ts`, and
`backend/test/transfer.integration.test.ts`. Review and reverse only these
specific hunks if rollback is required; both repositories contain unrelated
user-owned dirty changes. No migration, accounting rule, deployment, commit or
push occurred. The FE report has the Phase 7–8 route/feedback matrix and
severity reassessment; those are source/widget findings, not BE runtime proof.

## Historical checkpoint — 2026-12-08 password capability projection

The `Account` response now includes `hasPassword: boolean` on Guest bootstrap,
registration, login, Google login, trusted transfer/recovery, and `GET/PATCH
/v1/me`. The value is derived from the authenticated account's
`account_credentials` password-provider row; neither a default password nor
the password hash is returned. The Node Flutter profile uses this field to
show “Đổi mật khẩu” only when a password credential exists. OpenAPI and
PostgreSQL HTTP integration assertions were updated for Guest, password and
Google-only cases. This is an additive projection only; no migration or auth
mutation changed.

Verification at that checkpoint: TypeScript typecheck PASS; offline unit/golden suite
28/28 PASS using the installed Node 20 runtime (not a Node 24 acceptance run).
PostgreSQL integration for this new projection remains unverified in this
environment because Node 24 and an isolated test database are unavailable.

## 2026-11-23 — Node Home projection for restored Flutter UI

`GET /v1/home` now returns `expenseCount`, per-group `lastExpenseTitle`,
`recentActivities` (expense creations and PAID records), `biggestExpense`, and
`topSpender` in addition to the pre-existing membership-scoped totals. All
queries run in the same read-only repeatable-read transaction and filter by
the authenticated account's memberships. Amounts remain decimal strings; no
accounting mutation or rule changed. The Flutter Node UI uses the original
Home activity/statistics widgets and only formats server values for display.
OpenAPI and PostgreSQL HTTP tests cover empty and populated projections.

Current source: Node 24 typecheck/build PASS; `business.integration` and
`contract.integration` against the local PostgreSQL 18 test container:
15/15 PASS. This is **not** a full backend-suite PASS: the current API
container lacks migration-admin credentials for migration/backup tests and
contains stale compiled tests from older sources. Full-suite environment
repair and rerun remain open; this update does not change N-07's PARTIAL status.

**Verdict: PARTIAL / N-07 chưa PASS.** Phase A local/test đã triển khai. Firebase test export/import thật và Android/iOS physical UAT **BLOCKED**, không thay bằng fixture hoặc simulator. Không deploy, cutover, commit/push, hoặc truy cập Firebase. Google Login/Linking ngoài phạm vi N-07 này; code N-06 được giữ nguyên.

## A. Server-side identity guard và request→response security

| Luồng | Request / xác thực / authorization | Mutation và response đã kiểm thử | Giới hạn |
|---|---|---|---|
| Login existing | Guest bearer + target password; `identityGroups()` kiểm owner, membership, linked active Member trong PostgreSQL | Guest có data: `guest-transfer-unavailable` sau credential validation, không revoke Guest; session đích không được cấp. | Chưa có physical UAT. |
| Legacy email complete | Guest bearer bắt buộc + token một lần + password mới; `assertGuestCanSwitchIdentity()` khóa live session/account và kiểm tra cả ba đường identity | Không bearer: 401. Guest owned/joined: 409 `guest_transfer_required`, token chưa consume, UID cũ vẫn pending, Guest đọc nhóm được. Empty Guest: token consume + session switch atomically. Error body không có token/UID/session. | Chưa có email provider thật; rate limit và generic request response vẫn theo N-06. |
| Legacy Google fixture complete | Guest bearer và fixture-signed subject; cùng server guard trước activation | Không link theo email; account migration không xảy ra nếu Guest có data. Source Guest session chỉ revoke khi target session được tạo. | Không triển khai Google Login thật trong N-07. |
| Trusted transfer | Guest bearer + target password + random recovery key; kiểm overlap trước mutation trong transaction | Same-group zero business mutation; no-overlap bảo toàn IDs/PAID/quota. Password/key không echo trong response. | Google target proof chưa có, ngoài phạm vi N-07 này. |
| Transfer recovery | Target password + source UID + key, đối chiếu hash với completed transfer; rate limited | Chỉ cấp lại target session, không chạy lại transfer. Replay được phép để phục hồi nhưng không tạo mutation nghiệp vụ; key/password không echo. | Thiết bị thật và lost-response qua mạng thật chưa kiểm chứng. |

Fastify giới hạn body 16 KiB, schema từ chối field lạ; logger production có redact Authorization, cookie, password, refresh/token/transferKey. Đã kiểm trực tiếp HTTP error/success body chống lộ credential/key; **chưa kiểm chứng output logger development bằng bài test thu log**, nên đây vẫn là mục cần audit trước staging/public.

## B. Recovery key trên Node test app

`SecureNodeTransferRecoveryVault` lưu source UID, email đích chuẩn hóa và random 256-bit transfer key trong Flutter Secure Storage; không lưu password. `NodeUiController.transferGuest()` ghi intent **trước** HTTP transfer. Nếu secure write lỗi, không gửi request và giữ Guest. Khi response mất sau commit, intent sống qua app restart; UI chỉ cho recovery với đúng email đích và password. Không tự bootstrap Guest mới nếu chỉ còn pending intent; chặn login/register/logout/legacy switch khi pending. Sau khi session đích được lưu, xóa intent; nếu xóa secure storage thất bại, thông báo lỗi và giữ intent để xử lý an toàn.

Mock secure-storage test chứng minh persisted key, lost response, restart, wrong-email rejection, recovery, replay no switch và write failure no request. **Keychain/Android Keystore qua app kill trên thiết bị thật chưa PASS.**

## C. Migration rehearsal

Chưa được Product Owner xác nhận Firebase test project ID/quyền đọc. `.firebaserc` hiện có default `splitvibe-dev`, nhưng đó **không phải** sự chấp thuận N-07 để export. Không gọi Firebase CLI/SDK tới project này.

Fixture `synthetic-firebase` với PostgreSQL test kiểm: checksum mismatch, orphan quarantine zero writes, UID collision, import lại idempotent, mid-import SQL conflict rollback toàn transaction, reconciliation nhóm/Member/membership/expense/PAID/PENDING/quota/invite/BigInt. **Không có Firebase source backup/export/read-only proof hoặc Firebase↔Node accounting parity thật.**

## D. Physical devices / endpoint preflight

- `flutter devices --machine`: chỉ iPhone 15 **Simulator**, macOS và Chrome; không có điện thoại thật.
- `xcrun xctrace list devices`: iPhone **Turtle (iOS 18.3.1) Offline**; không phải UAT PASS.
- `adb devices -l`: danh sách rỗng.
- `NodeBackendTestConfig.approvedLocalEndpoint()` chỉ nhận HTTP loopback. Trên điện thoại, loopback là chính điện thoại; cần Product Owner chốt LAN test hay HTTPS staging và cấu hình an toàn trước UAT. Không tự mở HTTP LAN hoặc deploy.

Vì vậy Android UAT và iOS UAT đều **BLOCKED**; model/version/build variant và từng case end-to-end chưa thể ghi PASS.

## E. Regression

- PostgreSQL 18 local Docker, migrations 001–008 trên database N-07 test mới; 001–007 không sửa.
- Node.js 24 `npm test` lần cuối: **106/106 PASS**, gồm 21 accounting golden vectors, Fastify HTTP/PostgreSQL authorization, transfer recovery replay, concurrency, migration fixtures và backup drill.
- Flutter `flutter analyze`: **0 issues**. Full `flutter test --reporter compact` với Node loopback + PG test sạch: **385/385 PASS**. Targeted secure recovery tests 2/2 PASS.
- Một lượt rerun trên DB đã dùng nhiều lần trả 429 do limiter Guest theo IP loopback; không nới limiter. Chạy lại trên DB test mới để xác minh full regression.
- Sau regression đã tắt hai server loopback và xóa đúng hai DB dữ liệu giả do N-07 tạo (`tripi_test_n07_20261027`, `tripi_test_n07_flutter_verify_20261027`). Docker container, role và database khác giữ nguyên; kết quả test được ghi trong báo cáo này.

### Files changed in N-07

- Backend: `backend/src/http.ts`, `backend/openapi.yaml`, `backend/test/legacy_email.integration.test.ts`, `backend/test/legacy_google.integration.test.ts`, `backend/test/legacy_import.integration.test.ts`, `backend/test/transfer.integration.test.ts`, báo cáo này.
- Flutter Node-only: `lib/data/node_api/node_api_client.dart`, `lib/data/node_api/node_transfer_recovery_vault.dart`, `lib/main_node_test.dart`, `lib/screens/node_test/node_ui_controller.dart`, `lib/screens/node_test/node_ui_shell.dart`, `lib/screens/node_test/node_migration_screen.dart`, `test/node_api/node_n06_backend_integration_test.dart`, `test/node_api/node_transfer_recovery_test.dart`.
- Không sửa `lib/main_firebase.dart`, Firebase Rules/config, migrations 001–007, golden fixture hay accounting domain trong N-07.

## Blocker / priority

1. **P0:** xác nhận đúng Firebase test project và quyền read-only, nguồn backup/export; không dùng `splitvibe-dev` chỉ vì là default trong repo.
2. **P0:** kết nối Android thật và iPhone thật/signing; chọn Node test endpoint LAN/HTTPS staging đã phê duyệt.
3. **P1:** device Keychain/Keystore, lifecycle, SSE, deep link/QR, two-device concurrency/lost-response UAT chưa chạy.
4. **P1:** log capture security test cho non-test Fastify logger; chứng minh redaction trên môi trường chạy tương ứng.

Không có Firebase production access/write, không dual-write, không sửa Firebase production entrypoint. Dừng N-07 để Product Owner cung cấp môi trường test/thiết bị và nghiệm thu phần local.

## F. Tiếp tục N-07 theo phạm vi simulator + security audit (2026-10-27)

Gói yêu cầu sau thay thế tiêu chí *physical-device/Firebase export* của báo cáo Phase A bằng Android Emulator + iOS Simulator + cross-client + security hardening local/test. Các kết quả physical/Firebase ở trên vẫn là lịch sử, **không** được tính là PASS từ simulator. Verdict hiện tại: **PARTIAL** vì chưa chạy trọn ma trận UAT offline/lifecycle/email/deep-link/QR trên hai simulator.

### Bằng chứng chạy thật

| Bài | Kết quả | Giới hạn |
|---|---|---|
| Android Pixel_7 API 34, debug Node entrypoint | PASS 1/1: Guest, tạo nhóm/Member/Expense, PENDING→PAID, secure session restore, đọc lại PAID, xóa nhóm | `integration_test/node_simulator_uat_test.dart`; Node API và PostgreSQL 18 thật, `adb reverse` tới loopback; chưa phải toàn bộ UI matrix. |
| iPhone 15 Simulator iOS 17.5, debug Node entrypoint | PASS 1/1 cùng bài; Keychain-backed session restore | Cùng bài test trên iOS Simulator; không thay cho iPhone thật. |
| Android ↔ iOS | PASS hai vai: hai Guest join cùng invite qua API thật, Android tạo Expense, iOS nhận SSE/refetch, sửa Expense và mark PAID; Android nhận event, đọc PAID và bị 409 khi dùng revision cũ | `integration_test/node_cross_simulator_test.dart`, điều phối test-only tại `tool/run_node_cross_simulator_uat.mjs`; không mock nghiệp vụ. Nhóm cross-client được xóa qua creator API. |
| Android secure transfer recovery | PASS 1/1: backend commit, test transport làm mất **response**, recovery key lưu secure storage, tạo lại controller, recover đúng UID, Expense ID/PAID ID giữ nguyên | Không mô phỏng kill process/thiết bị thật. |
| iOS secure transfer recovery | PASS 1/1 tương đương trên Keychain Simulator | `integration_test/node_simulator_recovery_test.dart`; không mô phỏng kill process/thiết bị thật. |

Screenshot renderer thật trước khi integration test: `/tmp/tripi-n07-android-home.png`, `/tmp/tripi-n07-ios-home.png`. Đây là ảnh Guest Home rỗng, không phải bằng chứng các flow khác. PostgreSQL sau cross-client cleanup: `cross_groups=0`, `cross_expenses=0`, `cross_settlements=0`.

### Security findings và hardening

1. **P1 đã sửa — SSE authorization drift.** `src/events.ts` trước đây cho stale session của account `migration_pending` mở `/v1/events` (HTTP 200), trong khi `/v1/me` trả 401. Test PostgreSQL/HTTP tái hiện đỏ; nay cả lúc mở stream và mỗi lần poll đều yêu cầu `accounts.migration_state='active'`. Targeted SSE 10/10 PASS, full backend PASS.
2. **P1 đã sửa — invite token trong request log.** Fastify non-test logger trước đây ghi raw URL `/v1/invites/TEST1234`. `src/http.ts` nay redact `req.url`/`req.originalUrl`; `test/log_redaction.integration.test.ts` chạy logger thật, xác nhận mã mời và password giả không xuất hiện trong log/error response.
3. **P1 đã sửa — local HTTP test entrypoint có thể bật trong release.** `NodeBackendTestConfig.approvedLocalEndpoint()` nay fail closed khi `kReleaseMode`; test cấu hình chứng minh cờ test vẫn không thể chấp nhận loopback HTTP trong release. Không sửa `main_firebase.dart` hoặc global Android/iOS cleartext policy.
4. **Runtime/UI đã sửa — controller dialog dispose sớm.** Android integration lần đầu bắt `TextEditingController was used after being disposed` khi đóng dialog Tạo nhóm. `node_ui_shell.dart` đợi `ModalRoute.completed` trước khi dispose controller của các dialog Node; Android/iOS rerun PASS.

Các lớp đã kiểm qua source và regression: password Argon2id có salt/parameters trong `src/security.ts`; access/refresh/verification/recovery token chỉ lưu hash trong PostgreSQL; refresh rotation và logout race, legacy email policy, identity guard, same-group zero mutation, group IDOR, PAID immutability, quota CAS, SSE membership/session revocation, 16 KiB body limit và unknown-field rejection đều có HTTP/PostgreSQL tests trong full suite. `npm audit --offline --omit=dev` báo 0 advisory trong metadata local; **không** chứng minh không có CVE mới vì không truy vấn advisory online. Scan tĩnh backend/Flutter phần Node không thấy private key hoặc debug token hardcode; đây không phải bảo đảm tuyệt đối cho artifacts ngoài source.

### Regression cuối và cleanup

- Node.js 24 `npm test` trên PostgreSQL 18 test: **108/108 PASS**, gồm 21/21 golden vectors; `npm run build` PASS.
- Flutter `flutter analyze --no-pub`: **0 issues**.
- Flutter `TRIPI_NODE_TEST_URL=... TRIPI_NODE_N06_TEST_URL=... flutter test --reporter compact --no-pub`: **385/385 PASS, 0 skip** (fixture email/Google giả, không Google thật).
- Các test simulator/cross-client ở bảng trên PASS riêng; `flutter test` mặc định không tự chạy `integration_test/`.
- Đã dừng Node API/test harness loopback và xóa **duy nhất** DB `tripi_test_n07_simulator_20261027` do lượt N-07 này tạo; PostgreSQL container, role và DB khác giữ nguyên. Nhóm giả bị sót từ lần Android test đỏ cũng được dọn cùng DB. Không truy cập Firebase/Google, không deploy/cutover/commit/push.

### Khoảng trống trước nghiệm thu toàn N-07

- **P1/UAT:** chưa chạy đầy đủ trên *cả hai* simulator: email verification/reset UI qua mail sink, group/member/expense edit/delete toàn matrix, offline→reconnect, background/foreground, force-stop/relaunch process, SSE replay khi mất mạng. Một phần có HTTP/widget tests nhưng không được ghi là simulator PASS.
- **P1/UAT:** Node test UI hiện chỉ hỗ trợ nhập invite code; chưa chứng minh deep-link/QR path ở Node entrypoint, không lấy Firebase flow làm bằng chứng thay thế.
- **P1/security/ops:** backend chưa có production config/HTTPS/reverse-proxy trust model, nên các bằng chứng local HTTP không phải security sign-off cho public deployment. Brute-force phân tán nhiều IP và advisory mới ngoài cache offline chưa được đánh giá trên hạ tầng production.
- Không có P0 mới còn mở được chứng minh trong local test; **không** tuyên bố hệ thống an toàn tuyệt đối. Verdict N-07 phạm vi simulator: **PARTIAL**, chờ chạy nốt các case trên trước khi Product Owner nghiệm thu PASS.

## G. Tiếp tục audit input HTTP (2026-10-27)

Thêm regression Fastify/PostgreSQL thật trong `backend/test/http.integration.test.ts`: JSON hỏng trả `400 invalid_request` không lộ parser/SQL/stack; Bearer sai cú pháp trả `401 unauthorized`; ID chứa chuỗi giống SQL injection không trả dữ liệu nhóm và không lộ câu SQL/stack. Đây là kiểm thử một số input đại diện, **không** phải chứng minh toàn bộ API miễn nhiễm injection. Test targeted **11/11 PASS**; backend full `npm test` với Node 24 và PostgreSQL 18 test sạch **109/109 PASS**, gồm 21/21 golden vectors. Không đổi production code, schema hay migration trong lượt này.

Lượt full đầu không có biến migration-admin nên không hợp lệ; shell mặc định còn trỏ Node 20 và gây `SIGSEGV` trước khi chạy targeted test. Đã dùng Node 24.22.1 được bundle sẵn và cấu hình migration-admin test để chạy lại thành công. Hai database giả chỉ dành cho lượt này (`tripi_test_n07_security_20261027`, `tripi_test_n07_security_full_20261027`) đã xóa sau khi xác nhận không có connection; kiểm tra còn lại **0**. Role `tripi_test_app` trong cluster test đã được cấp lại mật khẩu tạm khi chạy suite; các tiến trình test khác dùng role này cần thiết lập lại mật khẩu của riêng mình. Không đụng Firebase, Google, môi trường production, hoặc Flutter source.

Flutter full 385/385 và analyze 0 issues ở mục F vẫn là lần chạy gần nhất: **không chạy lại Flutter trong lượt G** vì chỉ thêm backend test. Các khoảng trống simulator/lifecycle ở mục F vẫn mở; verdict N-07 **PARTIAL**.

## H. Expense edit/delete sau PAID trên hai simulator (2026-10-27)

Mở rộng `integration_test/node_simulator_uat_test.dart` bằng thao tác sửa Expense qua UI sau khi mark PAID và xóa Expense qua UI. Kiểm qua Node API/PostgreSQL thật: khoản PAID giữ nguyên ID, sửa `100→150` tạo PENDING `25`, xóa Expense giữ PAID `50` và tạo PENDING đảo chiều `50`; secure session restore đọc lại đúng trạng thái. Android Pixel_7 API 34 **1/1 PASS**, iPhone 15 Simulator iOS 17.5 **1/1 PASS**. Một lượt Android fail vì test tap nút ngoài viewport; harness được sửa bằng `ensureVisible`, rerun PASS. Một lượt khác SKIP vì dùng sai tên `dart-define`; không tính PASS.

Flutter `flutter analyze --no-pub`: **0 issues**. `flutter test --reporter compact --no-pub` không bật fixture endpoints: **381 PASS, 4 SKIP, 0 FAIL**. Lần full có fixture endpoints ở mục F là **385/385 PASS** trước thay đổi test-only này; không được diễn giải lượt 381/4 là 385 PASS mới. Backend full ở mục G: **109/109 PASS**. Sau UAT, `groups=0`, `expenses=0`, `settlements=0` trong DB giả; đã dừng Node server, tắt Android Emulator do lượt này mở và xóa đúng DB `tripi_test_n07_simulator_edit_20261027`. Không sửa Flutter production, Firebase, SQL migration hay accounting; không deploy/cutover/commit/push.

Các phần chưa thử trên simulator vẫn gồm email verification/reset UI, toàn bộ Member/Group CRUD, network loss và SSE replay sau reconnect, background/foreground, force-stop/relaunch và Node deep link/QR. Verdict N-07 tiếp tục **PARTIAL**.

## I. N-07 Continuation — 2026-10-28

**Verdict: PARTIAL.** Chỉ dùng Android Pixel_7 API 34, iPhone 15 Simulator iOS 17.5, Node 24, Fastify và PostgreSQL 18 trong container test riêng `tripi-n07-c-db`. Không truy cập Firebase/Google, không deploy/cutover/commit/push, không sửa migrations 001–008 hoặc accounting. Container này có DB/role runtime riêng; không đổi mật khẩu role `tripi_test_app` của cluster Checkpoint B dùng chung.

| Hạng mục | Android Emulator | iOS Simulator | Giới hạn |
|---|---|---|---|
| Legacy email verification + đặt mật khẩu một lần | PASS 1/1 | PASS 1/1 | Mail sink giả, tài khoản legacy giả. Resend trong 60 giây không cấp token; token sai, rotated và expired không đổi Guest; token mới hoàn tất. Policy 15 phút/60 giây/5-email/20-IP vẫn do backend thực thi; concurrency/rate-limit có PostgreSQL tests trong full suite. |
| Password reset thông thường cho account active | NOT IMPLEMENTED | NOT IMPLEMENTED | Node API chỉ có `/v1/auth/legacy-email/request` + `/complete`; chưa có reset-password API/UI. Không ghi PASS thay cho legacy setup. |
| Expense response mất sau commit → retry | PASS 1/1 | PASS 1/1 | `node_simulator_network_uat_test.dart` dùng transport chỉ đánh rơi response **sau** commit thật, kiểm một Expense duy nhất và cùng idempotency key. |
| TCP read outage, SSE cắt/reconnect/refetch | PASS 1/1 | PASS 1/1 | Kết nối tới loopback port không có server trả network error nhưng giữ secure session; cắt stream SSE một lần, reconnect và nhận `member.updated`, đọc snapshot server. Không phải tắt Wi-Fi/4G ở OS. |
| Cross-client invite, Expense create/edit/delete, SSE, CAS 409, PAID/PENDING | PASS vai Android | PASS vai iOS | Hai process simulator cùng PostgreSQL; creator xóa group qua API. Cross group/Expense/Settlement không còn sau cleanup. |
| Transfer commit + mất response + force-stop + app process mới | PASS prepare/recover | PASS prepare/recover | Pha 1 `flutter drive --keep-app-running`; force-stop bằng `adb am force-stop` / `simctl terminate`; pha 2 `flutter test` để có exit code đúng. Recovery key sống qua process, target session lưu, key xóa, PAID đọc lại, group xóa qua API. Không phải physical-device UAT. |
| Background/foreground bằng OS, token hết hạn khi background | Chưa chạy | Chưa chạy | Có unit tests cho `NodeUiController` và backend token expiry nhưng không nâng thành simulator PASS. |
| `splitvibe://join`, QR trong Node entrypoint | NOT IMPLEMENTED | NOT IMPLEMENTED | `main_node_test.dart` và Node UI chỉ có nhập invite code. Không dùng Firebase deep-link flow làm bằng chứng Node UI. |

### Phát hiện và bản vá

1. **P2 Node test UI — mã xác minh hiển thị rõ khi nhập.** `node_migration_screen.dart` nay che token, tắt suggestions/autocorrect; password đã được che. Simulator tests kiểm thông báo không chứa mã/mật khẩu. Đây là bảo vệ UI, không có bằng chứng lộ qua HTTP/log.
2. **P2 Node test UI — lỗi cũ ghi đè thông báo resend thành công.** Xóa `state.error` khi bắt đầu thao tác mới; test email trên Android/iOS đã bắt đỏ rồi PASS sau sửa.
3. **P2 test harness — expire token giả đôi lúc vi phạm CHECK `expires_at > created_at` và trả 500.** Fixture-only `n06_ui_harness.ts` nay dịch cả `created_at` và `expires_at` về quá khứ hợp lệ; không sửa migration/backend policy.
4. **P2 Android secure-storage warning:** một lượt force-stop/relaunch ghi `EncryptedSharedPreferences initialization failed ... bad base-64`, sau đó plugin 10.3.4 dùng custom cipher mặc định AES-GCM với key cipher RSA-OAEP qua Android Keystore; recovery vẫn PASS. Chưa có bằng chứng token/key trong log hay plaintext storage. Cần kiểm thêm trường hợp upgrade app có dữ liệu cũ trên thiết bị thật; không tự đổi thuật toán lưu trữ khi chưa có dữ liệu tương thích.
5. Test harness `flutter drive` từng in `[E]` nhưng process exit 0; không dùng exit code driver làm chứng cứ pha 2. Lượt nghiệm thu cuối chạy pha 2 bằng `flutter test`, exit 0 và `All tests passed!` trên cả hai simulator.

`http.integration.test.ts` thêm assertion `/__fixture/*` trả 404 ở Fastify bình thường; fixture routes nằm duy nhất trong `test/support/n06_ui_harness.ts`, require `TRIPI_ENV=test`, host loopback và cờ explicit, không có trong runtime Docker image (`Dockerfile` chỉ copy `dist/src`). Backend HTTP security suite vẫn kiểm Argon2id, role/IDOR, malformed JSON/Bearer/SQL-like ID, quota, PAID, CAS, token/session/recovery và logger redaction. `npm audit --offline --omit=dev` báo 0 advisory trong cache local; không chứng minh không có advisory mới.

### Regression và vệ sinh môi trường

- Backend `npm test` Node 24 + PostgreSQL 18 riêng: **109/109 PASS**, gồm **21/21 golden vectors**, 0 skip.
- Flutter full với `TRIPI_NODE_TEST_URL` và `TRIPI_NODE_N06_TEST_URL`: **385/385 PASS**, 0 skip; bốn fixture tests từng SKIP đã chạy thật với Fastify/PostgreSQL test.
- `flutter analyze --no-pub`: **0 issues**.
- Test simulator riêng: email **2/2**, network/SSE **2/2**, process recovery sau force-stop **2/2**, cross-client **2 vai PASS**. Lượt fail trong lúc phát triển harness không được tính PASS.
- Trước cleanup, còn **2 group giả** từ các lượt process-recovery thất bại lúc chỉnh test. Chúng chỉ ở DB của container N-07 riêng. Đã dừng hai API loopback, tắt Android Emulator do lượt này mở, rồi `docker stop` + `docker rm -v` đúng container `tripi-n07-c-db` và anonymous volume của nó. Test data đó đã bị xóa vĩnh viễn; container/DB Checkpoint B dùng chung vẫn `healthy`, không đổi role/credential của nó. iOS Simulator có sẵn từ trước được giữ nguyên.

**Chưa đạt N-07 PASS:** password reset active account và Node deep-link/QR là NOT IMPLEMENTED; background/foreground OS và token expiry khi background chưa được chạy; network test là transport/loopback simulation, chưa phải tắt mạng OS. Cần Product Owner quyết định liệu các tính năng NOT IMPLEMENTED thuộc scope Node UI trước nghiệm thu hay được chuyển checkpoint riêng; không tự phát minh API auth mới.

## J. N-07 Continuation — active reset, Node invite và OS/security (2026-10-29)

**Verdict: PARTIAL.** Chỉ dùng PostgreSQL 18 test trong container riêng, mail sink giả, Android Pixel_7 API 34 Emulator và iPhone 15 iOS 17.5 Simulator. Không truy cập Firebase/Google, không gửi email thật, không deploy/cutover/commit/push. Migrations 001–008 và accounting/golden vectors không sửa.

### Đã triển khai và kiểm chứng

- Active password reset: migration mới `009_active_password_reset.sql`; `/v1/auth/password-reset/request` trả generic 202 cho email tồn tại/không tồn tại; `/complete` xác minh token hash một lần, Argon2id password mới, vô hiệu mọi reset token mở và revoke toàn bộ session trong một transaction; không tạo session mới. Mail worker chỉ gửi token của intent đã commit qua sink giả. OpenAPI và Node UI Quên mật khẩu đã cập nhật. PostgreSQL/Fastify tests kiểm TTL 15 phút, cooldown 60 giây, rotation/replay/concurrent consume, session/access/refresh revocation, rate limit **dùng chung** 5/email và 20/IP với legacy, rollback/outbox; targeted 4/4 PASS. Node UI reset trên iOS/Android Simulator qua fixture mail sink: mỗi nền tảng 2/2 PASS, gồm mã sai/cũ/hết hạn và Guest session giữ nguyên. Lượt Android đầu fail do dùng lại fixture legacy một lần từ lượt iOS; khởi động fixture mới rồi rerun PASS, không sửa policy.
- Deep link `splitvibe://join?token=`: parser Node-only kiểm scheme/host/path/query/token nghiêm ngặt; cold/running/background iOS Simulator đã mở preview và chỉ join sau xác nhận. Android Emulator đã mở preview khi app đang chạy và sau `am force-stop` + OS VIEW intent; trước xác nhận, DB chỉ có creator membership. Ảnh Android: `/tmp/tripi-n07-android-invite-preview.png`; ảnh iOS sau join: `/tmp/tripi-n07-ios-invite-joined.png`. Manual code/URL dùng cùng Node preview/join API; QR hiển thị bằng `qr_flutter` đã có sẵn, không tải package. Parser/widget tests kiểm URL độc hại bị từ chối trước HTTP và preview không tự join. **Chưa kiểm quét quang học bằng Camera trên cả hai simulator**; vì vậy QR end-to-end chưa PASS.
- OS lifecycle iOS: background/foreground, access token hết hạn lúc background rồi refresh rotation 0→1 khi foreground; session revoke lúc background khiến foreground xóa account/group cũ và hiển thị lỗi phiên, không giữ stale UI. Test widget cho revoked-session trước đó đỏ rồi PASS sau sửa. Android force-stop/relaunch qua OS intent giữ được route deep link. Các case Android token expiry/revocation, logout/restart, pending transfer lúc app kill chưa chạy hết ma trận OS của gói này.
- Network: các bài transport/loopback lost-response, idempotency, SSE reconnect/refetch và cross-client Android↔iOS ở mục I vẫn PASS trong phạm vi đã ghi; **chưa chứng minh ngắt mạng cấp OS**. `adb reverse` giữ đường loopback kể cả khi tắt radio, iOS Simulator không có primitive network toggle tương đương được xác minh; không diễn giải transport fault là OS network PASS.

### Security findings

1. **P1 đã sửa — stale account data sau session bị revoke.** `NodeUiController._recordFailure` trước đây để lại account/home/group/balances khi refresh/SSE trả auth-expired. Sau sửa đóng SSE, xóa snapshot/intent của account cũ; targeted lifecycle 3/3 PASS và iOS foreground thực tế không hiện dữ liệu cũ.
2. **P2 đã sửa — app_links platform stream trong widget-test host.** Listener cũ gọi EventChannel không có plugin, gây `MissingPluginException` bất đồng bộ và full UI integration đỏ. `NodeInviteLinks.start` chỉ đăng ký Android/iOS; unsupported host giữ nhập mã thủ công. Test Node UI ↔ Fastify/PostgreSQL đỏ rồi xanh; Android/iOS OS-link vẫn mở preview.
3. **P2 đã sửa — readiness trả migration version cũ.** Sau migration 009, `/health/ready` còn báo 8; sửa thành 9 và thêm HTTP assertion. Không nới auth/rules.

Audit request→response đã rà: password reset không trả account existence/password hash/token; token chỉ lưu hash trong DB và không vào URL reset API; Fastify redacts authorization, token, password, refresh/transfer key và URL chứa invite; body limit 16 KiB, malformed JSON/Bearer/SQL-like IDs có tests; group/invite/SSE authorization, quota, CAS và PAID được regression HTTP/PostgreSQL bao phủ. Fixture endpoint chỉ ở test harness loopback/test flag, không nằm trong runtime Docker image. `npm audit --offline --omit=dev` báo 0 advisory từ cache hiện có, **không** phải kiểm tra CVE online mới. Không có P0 mới được chứng minh; đây không phải chứng nhận bảo mật tuyệt đối. URI invite do OS xử lý có thể hiện trong log hệ điều hành/notification của môi trường test, nên không dùng token thật trong bằng chứng công khai.

### Regression và giới hạn

- Backend Node 24 + PostgreSQL 18: `npm test` **113/113 PASS**, 0 skip, gồm **21/21 golden vectors**; `npm run build` PASS. Migrations 001–009 áp dụng trên DB rỗng và migration/concurrency suite PASS.
- Flutter `flutter analyze --no-pub`: **0 issues**. Full `flutter test` với hai endpoint loopback trên DB test sạch: reporter JSON `success=true`, 0 error, 0 skip (491 successful `testDone` events gồm các entry ẩn của runner; không diễn giải số này là 491 test cases). Bốn fixture tests đã chạy, không skip. Lần đầu full fail vì plugin không có trong host test; các lượt chạy lại trên DB đã dùng bị 429 hợp lệ do limiter theo IP, nên lượt nghiệm thu cuối dùng DB test mới, không nới rate limit.
- Không xác minh physical-device UAT, Firebase test export/import, optical QR scan, OS-level radio/network outage, toàn bộ Android OS token-expiry/transfer lifecycle hay production mail delivery. Do đó **N-07 chưa đủ điều kiện PASS toàn checkpoint**.
- Sau kiểm thử, đã dừng hai Node server loopback và Android Emulator do lượt này khởi chạy; đã `docker stop` + `docker rm -v` **đúng** container `tripi-n07-reset-db` cùng volume chứa ba DB dữ liệu giả của lượt này. Đây là dữ liệu test bị xóa không thể khôi phục từ container đó. Container dùng chung `tripi-checkpoint-b-test-db-1` vẫn healthy, không bị sửa/xóa. iOS Simulator có sẵn từ trước được giữ nguyên.

### Files của lượt continuation

Backend: `backend/migrations/009_active_password_reset.sql`, `backend/src/database.ts`, `backend/src/http.ts`, `backend/src/legacy_mail.ts`, `backend/openapi.yaml`, `backend/test/password_reset.integration.test.ts`, `backend/test/http.integration.test.ts`, `backend/test/migration.integration.test.ts`, `backend/test/backup_restore.integration.test.ts`, `backend/test/support/n06_ui_harness.ts`, báo cáo này. Flutter Node-only: `lib/data/node_api/node_api_client.dart`, `lib/screens/node_test/node_password_reset_screen.dart`, `node_invite_links.dart`, `node_invite_join_screen.dart`, `node_ui_shell.dart`, `node_ui_controller.dart`, các test Node API/UI/lifecycle và `integration_test/node_simulator_email_uat_test.dart`. Không sửa Firebase production entrypoint hoặc backend business/accounting contract.

## K. N-07 final gap closure (2026-10-29)

**Verdict: PARTIAL.** Chỉ dùng PostgreSQL test riêng, dữ liệu giả, Android Emulator và iOS Simulator. Không truy cập Firebase/Google, không deploy/cutover/commit/push. Bản Tripi hiện có trên Turtle không bị cài đè.

- Flutter full regression với Node API và N-06 fixture harness thật: reporter JSON ghi **492 pass events, 2 fail, 0 skip**, `success=false`. Bốn fixture tests từng SKIP đều PASS: N-04 Node HTTP/PostgreSQL, N-06 email/Google fixture, N-06 transfer/recovery/overlap, và Node UI guest/group/expense/PAID. Hai FAIL đều trong `test/config/ios_dev_physical_app_check_config_test.dart`: `Debug-devPhysical` thực tế vẫn khai báo `CODE_SIGN_ENTITLEMENTS`, còn `Profile` dùng `RunnerProfile.entitlements` thay vì `Runner.entitlements` như test yêu cầu. Cả hai entitlements files hiện rỗng. Đây là config drift thật, không phải lỗi môi trường; chưa sửa do gói này cấm thay production signing/entitlements. Không nới/bỏ assertion. `flutter analyze --no-pub`: **0 issues**.
- Group list: `group_list_screen.dart` giữ tiêu đề riêng một hàng ở phone width; tác vụ nằm hàng sau; card giữ name/amount/status trong cột rộng. Widget test 320px × text scale 1.6 PASS; integration render iPhone 15 Simulator và Pixel_7 Android Emulator ở 390px × 1.0 và 320px × 1.6 PASS, không có overflow exception. Ảnh: `/tmp/tripi-n07-ios-group-list-normal.png`, `/tmp/tripi-n07-ios-group-list-320-scale-1_6.png`, `/tmp/tripi-n07-android-group-list-normal.png`, `/tmp/tripi-n07-android-group-list-320-scale-1_6.png`. Ảnh dùng fixture giả, không có token/PII. Turtle **BLOCKED**: scheme physical hiện resolve về bundle `com.example.chiaTienUi`, trùng bản Tripi đã cài; chưa có profile/bundle test riêng được xác nhận, và không được đổi production signing để vượt blocker.
- QR/security: bổ sung HTTP/PostgreSQL test cho Guest và Registered join, preview không mutation, join lặp chỉ một membership/account, 401 khi chưa auth, 403 khi outsider tạo invite, token sai không được phản chiếu trong error. Các test hiện có về invite hết hạn/revoke, parser URL độc hại không phát HTTP, confirm-before-join và log redaction tiếp tục PASS. Quét camera vật lý Guest do Product Owner xác nhận PASS trước lượt này; không diễn giải đó là toàn bộ security matrix trên Turtle.
- Network/lifecycle: iOS và Android Simulator đều PASS lost-response sau commit → retry cùng idempotency key, TCP refused giữ session, SSE disconnect/reconnect → full refetch. Recovery hai process trên iOS PASS. Lượt Android đầu với `flutter drive` FAIL vì runner gỡ app giữa hai phase (package không còn sau chạy); chạy lại bằng `flutter run` giữ package, OS `am force-stop`, rồi phase recover PASS, recovery key sống qua relaunch và được xóa sau completion. Đây là harness failure đã xác minh, không đổi production code. **Chưa chứng minh OS-level radio/Wi-Fi outage**, Android token expiry/revocation khi background, hoặc full physical lifecycle; không ghi PASS các mục này.
- Backend Node 24 + PostgreSQL 18 test: `npm test` **114/114 PASS, 0 skip**, gồm **21/21 golden vectors**. `npm audit --offline --omit=dev`: 0 advisory trong cache local; không thay cho online advisory scan. Source/request-response review không thấy P0 mới: Argon2id, token hashes, reset rotation/rate-limit, group auth, SSE session/membership guard, invite URL logger redaction và generic 5xx response có regression. Android secure-storage plugin phát stack `EncryptedSharedPreferences` bad-base64 rồi fallback custom cipher trong lượt relaunch, nhưng recovery vẫn PASS; cần đánh giá plugin/fallback trên build/device thật, không suy diễn an toàn production từ simulator.

**Open blockers:** (1) hai Flutter signing tests đỏ cần Product Owner cho phép sửa config production một cách riêng biệt; (2) Turtle test build cần bundle ID/signing test độc lập; (3) OS-level network/background matrix chưa hoàn tất. Do đó N-07 chưa PASS toàn checkpoint. Không mở N-08.

**Cleanup:** đã dừng hai Node loopback servers và Android Emulator do lượt này khởi chạy; đã `docker stop` rồi `docker rm -v` đúng container `tripi-n07-final-db` cùng PostgreSQL volume chứa dữ liệu giả của lượt này. Dữ liệu giả trong volume đó không thể khôi phục sau xóa. Shared PostgreSQL container và iOS Simulator có sẵn được giữ nguyên. Không xóa Auth user hay tác động thiết bị Turtle.

## L. Controlled signing audit, OS lifecycle và network methodology (2026-10-30)

**Verdict: PARTIAL; signing không sửa.** Product Owner phê duyệt audit/sửa đúng hai sai lệch `project.pbxproj`, nhưng sau audit đã chọn **không phê duyệt** bổ sung App Attest key vào `Runner.entitlements`. Vì test thứ hai còn assertion bắt buộc file này chứa `com.apple.developer.devicecheck.appattest-environment`, chỉ sửa hai dòng pbxproj sẽ vẫn fail. Không nới test hoặc thêm entitlement ngoài phạm vi.

### Signing audit trước sửa

- `Runner.xcscheme` dùng Debug/Profile/Release; `devPhysical.xcscheme` dùng Debug-devPhysical cho Run/Test/Launch, Profile cho Profile, Release cho Archive. Resolved `xcodebuild -showBuildSettings`: Debug và Release trỏ `Runner/Runner.entitlements`; Profile trỏ `Runner/RunnerProfile.entitlements`; Debug-devPhysical cũng trỏ `Runner/Runner.entitlements`. Cả bốn giữ bundle `com.example.chiaTienUi`; team/certificate/profile không đổi.
- `plutil -p` xác nhận hai entitlements files hiện `{}`. `project.pbxproj`, `.xcconfig`, schemes và entitlement files không khai báo push, associated domains, keychain groups hoặc app groups. Firebase runtime vẫn cấu hình App Attest → DeviceCheck fallback, nên file Runner rỗng **không đủ** để chứng minh normal App Attest capability đúng. Không có bản signed physical build hiện tại được dùng làm bằng chứng capability.
- Diff dự kiến nếu chỉ sửa trong phạm vi duyệt: xóa đúng `CODE_SIGN_ENTITLEMENTS = Runner/Runner.entitlements;` khỏi Runner `Debug-devPhysical`; đổi đúng Runner `Profile` từ `RunnerProfile.entitlements` sang `Runner.entitlements`. Diff thực tế của lượt này cho signing: **0 dòng**. Hai test signing vẫn FAIL nguyên trạng; physical signing validation không chạy do blocker. iOS Simulator build cho lifecycle PASS nhưng không thay thế physical signing check.

### OS lifecycle/recovery và network

- Thêm integration test điều phối OS background/foreground trên **Android Emulator** (`adb HOME`/launch) và **iOS Simulator** (mở Settings/launch lại Tripi test). Cả hai nền tảng PASS token client-expiry khi background → refresh token rotation khi foreground; PASS server session revoke trong lúc background → account/home/group/balance cũ bị xóa, secure session bị xóa. Lượt Android đầu đỏ do test timeout 30s và đọc token trước khi refresh bất đồng bộ xong; sửa test chờ rotation thật, sau đó PASS. Lượt iOS revoke đầu hết 90s do phiên điều phối bị ngắt trước thao tác background; chạy lại hoàn chỉnh PASS. Không sửa production code.
- Thêm hai-phase logout test qua **app installation được giữ nguyên**: Android `flutter run` → OS `am force-stop` → `flutter run` và iOS `flutter run` → `simctl terminate` → `flutter run`. Cả hai PASS: Guest session đã logout không hồi sinh, Guest mới không thấy nhóm của UID cũ. Recovery key/PAID sau lost-response qua hai process đã PASS ở mục K; không dùng runner tự uninstall để kết luận persistence.
- Android Emulator Wi-Fi và mobile data cùng `0`, nhưng `adb reverse tcp:18088` vẫn tồn tại và app Node API/SSE test vẫn PASS. Điều này **chứng minh phương pháp radio toggle không cắt đường loopback hiện tại**; OS-level network outage **BLOCKED**, không ghi PASS. Đã bật lại Wi-Fi/data (`1`). iOS Simulator dùng mạng host; không tắt mạng host hoặc sửa firewall dùng chung. Transport fault, TCP refused, SSE reconnect/refetch và idempotent retry đã PASS như mục K, nhưng là cấp kiểm thử khác.
- Cross-client Android ↔ iOS chạy lại trên cùng Node/PostgreSQL giả: `android: PASS`, `ios: PASS`, API cleanup nhóm giả PASS. QR/deep-link và password-reset security suites nằm trong backend full regression.

### Security và regression

- Mở rộng logger HTTP regression với reset token và refresh token giả: không xuất hiện trong response hoặc non-test Fastify log; invite token/password assertions giữ nguyên. Backend Node 24 + PostgreSQL 18 test riêng: `npm test` **114/114 PASS, 0 skip**, gồm **21/21 golden vectors**. Không sửa backend runtime, migration, accounting hoặc API contract.
- Android `flutter_secure_storage 10.3.4` warning `EncryptedSharedPreferences ... bad base-64` tái hiện khi app có storage cũ qua process/reinstall. Plugin local source bắt lỗi trong nhánh dò/migrate EncryptedSharedPreferences cũ rồi fallback về custom cipher; default local source là AES-GCM với RSA-OAEP key cipher/Android Keystore. Logout/recovery dữ liệu giả vẫn PASS qua force-stop; không thấy token plaintext trong log. Chưa xác minh trên physical device hay chứng minh mọi dữ liệu legacy đều migrate được; không tự đổi cipher/storage format. Theo dõi như P2/risk chưa khép hoàn toàn.
- Flutter full regression với hai fixture endpoints test trên PostgreSQL DB riêng: **391 PASS, 2 FAIL** trong compact reporter; hai FAIL là signing test nguyên trạng. `flutter analyze --no-pub`: **0 issues**. Không tuyên bố Flutter full PASS. Không có P0 mới được chứng minh; offline/source audit không phải chứng nhận an toàn tuyệt đối.

**Open:** quyết định signing/App Attest entitlement, physical signing capability, OS-level network outage trên đường mạng thực sự của app, physical Android/iOS secure-storage/UAT. Không mở N-08, không truy cập Firebase/Google hay Turtle.

**Cleanup:** dừng bốn Node loopback processes và Android Emulator do lượt này khởi chạy; bật lại Wi-Fi/mobile data emulator trước khi dừng. `docker stop` + `docker rm -v` chỉ nhắm container `tripi-n07-lifecycle-db`; ba PostgreSQL DB cùng volume dữ liệu giả của lượt này đã bị xóa và không thể khôi phục từ container đó. Shared `tripi-checkpoint-b-test-db-1` và iOS Simulator có sẵn giữ nguyên. Không cài/gỡ bản Tripi trên Turtle.

## M. Android app-level OS network gap closure attempt (2026-10-30)

**Verdict: PARTIAL; Android app-level OS UAT BLOCKED by local disk space.** No iOS signing, Firebase/Google, migration, accounting, production endpoint, or backend source change in this continuation. The existing S1 App Attest C blocker remains open.

### Android Node test endpoint and release isolation

- `lib/core/config/node_backend_test_config.dart` now accepts `http://10.0.2.2:<port>` only when the Node-test and explicit Android-emulator OS-network compile-time flags are enabled, the platform is Android, and the build is non-release. `NodeApiClient` independently rejects that HTTP host in normal/release builds. Existing `127.0.0.1`/`localhost` test behavior is unchanged; arbitrary LAN/Internet HTTP hosts remain rejected.
- `android/app/src/debug/AndroidManifest.xml` references a debug-only network-security XML allowing cleartext solely for `10.0.2.2`; `android/app/src/main/AndroidManifest.xml` was not changed. `./gradlew --offline :app:processDebugMainManifest` and `:app:processReleaseMainManifest` both PASS. The merged debug manifest contains the XML reference; the merged release manifest contains no `networkSecurityConfig`, `usesCleartextTraffic`, or `10.0.2.2`. Unit tests cover opt-in, Android-only, release rejection and manifest placement. These are configuration/build checks, **not** an app-level connection PASS. The explicit flags are intended solely for the Node test entrypoint on an Android Emulator; no physical-device emulator attestation was claimed.
- Prior isolated socket preflight (section L continuation): no `adb reverse`; `10.0.2.2` returned HTTP 200 before outage, `Network is unreachable` with Wi-Fi and mobile data disabled, then HTTP 200 after restore. This is **socket-level path evidence only**.

### Blocked Android application UAT

- The only available AVD is `Pixel_7`. Emulator launch failed with `Your device does not have enough disk space to run avd` while `/System/Volumes/Data` had approximately 1.4 GiB free, later under 1 GiB. No emulator app was installed or started in this continuation; no app-level API/SSE disconnect, reconnect/refetch, background/foreground, offline revocation, stale-account clearing, or post-outage accounting assertion is marked PASS. No `adb reverse`, host network mutation, or data deletion outside this test was attempted to bypass the disk blocker.
- Existing simulator transport-fault/SSE/recovery results in earlier sections remain valid for their stated scope, but do not substitute for OS-level outage. Lost response after commit is transport fault injection, not an OS-outage result.

### Regression and fixture SKIP closure

- Node runtime was explicitly `v24.22.1`; PostgreSQL 18 ran in new loopback-only, disposable container `tripi-n07-gc-db`, not the shared Checkpoint B database. Migrations 001–009 applied unchanged. Full `npm test`: **114 PASS, 0 FAIL, 0 SKIP**, including **21/21 golden vectors**. The previous Node 20 SIGSEGV run is not counted.
- Four formerly SKIP Flutter integration tests all ran against loopback Fastify/PostgreSQL fixtures and PASS individually: `test/node_api/node_api_integration_test.dart` (N-04 HTTP/business matrix), `test/node_api/node_ui_integration_test.dart` (Node UI business flow), `test/node_api/node_n06_backend_integration_test.dart` (legacy email/Google *fixture*, no real Google access), and `test/node_api/node_n06_transfer_integration_test.dart` (trusted transfer/recovery fixture). Each SKIP was caused by absent `TRIPI_NODE_TEST_URL` or `TRIPI_NODE_N06_TEST_URL`; all are relevant to Node UI acceptance and therefore not accepted as permanent SKIPs.
- Reusing the same N-06 fixture database across several full-suite attempts produced expected cooldown/rate-limit/test-state interference. A fresh disposable database and `--concurrency=1` resolved this without changing policy or assertions. Final full Flutter run on fresh fixtures: **394 PASS, 1 FAIL, 0 SKIP**. The sole FAIL is the known normal Runner App Attest entitlement assertion (`Runner.entitlements` is still empty); it was not modified. `flutter analyze --no-pub`: **0 issues**. Targeted endpoint/secure-session tests and debug/release manifest test PASS.
- Security scope: Node API bound to `127.0.0.1` and PostgreSQL published on host loopback only; no password/token/recovery key was added to source or logs. New alias has explicit opt-in and release fail-closed checks. No new P0/P1 was demonstrated, but Android app-level security/revocation behavior remains unverified until the Emulator can start.

### Cleanup and remaining work

- Test-only database/container and loopback servers from this continuation are stopped and removed after the test run; shared PostgreSQL remains untouched. The fake data in the disposable PostgreSQL volume is not recoverable after removal. No Firebase/Google access, deploy, cutover, commit, push, or Turtle installation.
- Free enough local disk to boot `Pixel_7`, then run the actual Node test app through `10.0.2.2` with no `adb reverse` and record app/API/PostgreSQL evidence for OS outage, SSE/refetch, offline revocation, idempotency/CAS, PAID/PENDING, and foreground/background. iOS OS-network and App Attest C remain BLOCKED independently. N-07 is not accepted as PASS.

## N-07 continuation — email verification and local OIDC identity (2026-11-03)

### 2026-11-09 — Shared transfer Phase A

- Extracted the existing password transfer mutation into `executeTrustedTransfer` and completed-transfer recovery check/session issuance into `recoverTrustedTransfer`, both in `backend/src/http.ts`. Password remains the target-authentication method on its existing routes; no Google route calls the password HTTP endpoint and no second accounting mutation path was added.
- On a fresh isolated PostgreSQL 18 container `tripi-n07-phasea-20261109` (loopback 55442), TypeScript build PASS and targeted password transfer/recovery PASS. After both extractions, a second fresh DB `tripi_test_n07_phasea_final` passed full backend **125/125, 0 FAIL/SKIP**, including **21/21 golden vectors**. The prior run on a different role failed `backend_not_ready` inside backup drill because that test grants its fresh backup DB to `tripi_test_app`; the isolated container used that expected role, without changing assertions or rate policy.
- Phase B Google proof binding/transfer/recovery is **not yet implemented or tested**. Ordinary Google login still refuses Guest business data. Do not mark N-07 or Google transfer accepted. No Google/Firebase network access, deploy, cutover, commit/push or Turtle change.

### 2026-11-10 — Google trusted transfer Phase B (local/test)

- Migration `011_google_transfer_challenges.sql` adds short-lived, hash-only challenge/intent records. It does not edit migrations 001–009. Transfer challenge binds `source_uid`, live Guest session, hash of the transfer/recovery key, state and nonce for five minutes. At completion, Node verifies the signed fixture ID token and maps its `sub` to a registered active account; the challenge row is locked and consumed in the same transaction that calls `executeTrustedTransfer`. No client-supplied target UID/email/sub is trusted. An overlap rolls back challenge consumption and all business writes, preserving Guest session.
- Recovery requires the completed transfer record plus its original key to issue a **new** challenge bound to the recorded target UID. Completion verifies a fresh signed Google token and maps `sub` again; only an exact target match plus completed transfer/key reaches `recoverTrustedTransfer`. Proof replay, wrong key, cross-session use, expired proof and wrong Google identity are rejected. Ordinary Google login remains separate and still refuses a Guest with group data.
- Targeted HTTP/PostgreSQL Google tests **9/9 PASS**: new/mapped subject, email collision/linking, concurrent first login, successful transfer/recovery, cross-session/replay/wrong key/wrong target, overlap zero mutation/expiry, concurrent transfer exactly once, and logout prevents a stale proof from switching identity. Non-test logger probe also confirms the new transfer-key/OIDC fields are absent from logs and errors. Password transfer/recovery suite still PASS. Full Node 24/PostgreSQL 18 regression on a fresh isolated DB with migrations 001–011 after these additions: **129/129 PASS, 0 FAIL/SKIP**, including **21/21 golden vectors**. TypeScript build PASS.
- Flutter (no Flutter source changed in this phase): `flutter analyze --no-pub` PASS. Without fixture endpoints, full test had **394 PASS, 0 FAIL, 4 SKIP**; then a fresh migration-011 database and explicit loopback Fastify fake-mail harness were used for `flutter test --no-pub --reporter compact --concurrency=1`, yielding **398/398 PASS, 0 FAIL/SKIP**. The harness was stopped afterward. This is cross-stack fixture acceptance, not a physical-device or real-Google result.
- Security scope remains local/test with injected RSA fixture keys. Runtime server injects no real Google JWKS, so these routes fail closed outside the explicit harness. No Google/Firebase network access, deploy/cutover/commit/push or Turtle change. **N-07 still PARTIAL**: real Google, Node UI parity, Firebase removal/artifact scan, simulator/device UAT and full migration-011 Flutter fixture run remain open.

**Verdict: PARTIAL.** Local/test only. No Firebase/Google network access, deploy, cutover, commit, push or physical-device change.

- Added draft migration 010 (migrations 001–009 unchanged): normalized unique email claims, pending Guest registration, one-time hashed verification token, transactional fake-mail outbox, and hashed session-bound OIDC state/nonce. Existing accounts are reserved as `legacy_unverified`, not falsely marked verified. New email/password registration remains Guest until token completion and preserves UID. Rate policy: 15-minute token, 60-second resend, 5/email/15 minutes, 20/IP/15 minutes. PostgreSQL/HTTP tests cover rotation, expiry, concurrent consumption and generic duplicate-email response.
- Added local/test Google OIDC HTTP boundary with injected trusted RSA key set: session-bound five-minute challenge; verified signature/issuer/audience/expiry/nonce; subject mapping; new account only for unclaimed verified email; account linking only from an already authenticated registered Tripi session. An existing subject cannot be stolen; email collision never auto-merges. Ordinary Google login blocks Guest with group identity instead of silently switching account. Challenge state/nonce and ID token are redacted from non-test logger.
- One integration run caught a route-registration bug (link route nested in challenge handler, causing challenge HTTP 500); route placement was corrected and covered by HTTP/PostgreSQL regression. Backend Node 24 TypeScript build/typecheck PASS; full suite on a fresh isolated PostgreSQL 18 test DB with migration 010: **125/125 PASS, 0 FAIL/SKIP**, including **21/21 accounting golden vectors**. New targeted Google HTTP tests: **5/5 PASS**, including concurrent first login for one subject. A repeated full run on a previously used DB hit the expected email rate limit (429); the fresh-DB run passed without changing policy or assertions.
- Flutter Node test UI now requests email registration, prompts for one-time fake-mail token and preserves Guest session until completion; targeted widget test PASS. `flutter analyze --no-pub`: 0 issues. Baseline without fixture endpoints: **394 PASS, 0 FAIL, 4 SKIP**. After starting the explicit loopback fake-mail harness on a fresh PostgreSQL test database, the four formerly skipped fixture tests and registration widget test passed **5/5**; full fixture-backed `flutter test --no-pub --reporter compact --concurrency=1` passed **398/398, 0 FAIL, 0 SKIP**. This is local HTTP/PostgreSQL evidence, not simulator/physical-device UAT.
- **Open gaps:** server startup intentionally injects no real Google JWKS/client IDs and no production mail provider; real Google login is unavailable. No trusted Guest→Google transfer integration yet, so non-overlap Guest data still gets `guest_transfer_required` at ordinary Google login. Registered account linking is separate and works with fixture proof. Existing pending-email recovery UX is incomplete. Node UI feature parity, Firebase artifact removal, real device/network acceptance, and production HTTPS configuration remain open. These are blockers for N-07 completion.
- Test resources: isolated container `tripi-n07-identity-20261102` on host loopback port 55441 holds synthetic databases. `tripi_test_n07_identity_v2_20261102` is the backend-tested database; `tripi_test_n07_flutter_20261103` and `tripi_test_n07_flutter_full_20261103` were created for targeted/full Flutter fixture tests. Earlier draft `tripi_test_n07_identity_20261102` is not used. No database was deleted in this continuation; all loopback HTTP harness processes were stopped. Shared PostgreSQL and its role password were untouched.
# 2026-11-10 Phase C continuation (Flutter UI only)

The Flutter Node shell now exposes Home/Groups/Ranking/Profile tabs, profile-name editing via `PATCH /me`, device-local theme selection, onboarding, Node-safe Help, and About. Ranking consumes server-computed `totalPaid`/`totalOwed` decimal strings. Targeted widget tests and Flutter analyze pass. This is **partial UI parity**, not N-07 acceptance: normal-user Google login/link/Guest transfer/recovery UI and simulator verification remain incomplete. The backend was not modified in this continuation; its Phase B 129/129 PostgreSQL result is historical, not a fresh Phase C run. Firebase removal and Android/iOS artifact cleanliness remain unverified. No Google/Firebase real access, deployment, cutover, commit, or push occurred.

# 2026-11-11 Phase C2 — controlled Google UI/fixture UAT

- Flutter Node adapter/controller now separates Google login, registered-account linking, Guest→Google transfer and recovery. It obtains fresh challenge state/nonce from Node, accepts an in-memory ID token only from an injected proof provider, stores only the transfer/recovery key in secure storage, and uses the existing backend shared transfer/recovery routes. The fixture-token text field was removed from the legacy migration screen. The normal Node entrypoint injects no provider, so Google controls are hidden rather than presenting a nonfunctional production login.
- Security regression: Guest data blocks ordinary Google login; same-group conflict keeps Guest and clears an unused attempt; invalid proof/network failure preserves source session; cancellation before transfer submission removes the key; response loss after commit keeps recovery material and displays no stale Guest state; recovery uses a fresh challenge/proof and reaches the same target. Unit/widget Google UI tests **6/6 PASS**. The test harness's signed-OIDC token endpoint is in `test/support/n06_ui_harness.ts` only and accepts a fresh nonce; Docker mode requires explicit test environment and is published to host loopback only during UAT. No token/key is rendered in UI or logged by the reviewed paths. Backend HTTP logger redacts ID token, state, nonce and transfer key; backend full security tests passed. These checks do not prove absence of every possible leakage path.
- Node.js **v24.22.1** official macOS archive checksum verified. PostgreSQL **18** in a new isolated Docker test cluster, migrations 001–011 unchanged. Latest full backend test: **129 PASS, 0 FAIL, 0 SKIP**, including **21/21** accounting golden vectors, migration and backup tests. Flutter analyze PASS; fixture-backed full Flutter test: **405 PASS, 0 FAIL, 0 SKIP**. iPhone 15 Simulator iOS 17.5 C2 UI/transfer recovery **2/2 PASS**, existing expense/PAID/secure restore **1/1 PASS**. Pixel 7 Android 14 Emulator C2 **2/2 PASS**. Lost response was fault-injected after backend commit; these are simulator and local PostgreSQL results, not real Google or physical-device acceptance.
- Production blockers: no approved nonce-aware direct Google identity provider is wired in `lib/main.dart`; no real Google OAuth, production HTTPS endpoint, physical-device UAT, or Firebase data migration acceptance. Android debug APK and iOS Simulator app still contain Firebase runtime artifacts; Firebase removal gate **FAIL**, no deletion performed. N-07 remains **PARTIAL**. No Google/Firebase real access, deploy/cutover/commit/push or Turtle operation.
- Test hygiene: fixture-harness shutdown failed to delete its synthetic target account because two groups from earlier failed simulator attempts still referenced it. The entire disposable C2 PostgreSQL container (including those fake records), test Node modules volume/network and temporary downloaded Node 24 toolchain were removed afterward; the Android Emulator started for C2 was stopped. No shared database or real data was removed. Persistent-fixture cleanup should be hardened before long-lived test DB use.

Final post-change check: Flutter analyze PASS; targeted Google UI 6/6 PASS; fresh fixture-backed full Flutter 405/405 PASS with 0 FAIL/SKIP. The separate final loopback harness stopped cleanly; its isolated PostgreSQL 18 container and anonymous volume were removed. The temporary Node 24 download was moved to Trash (recoverable). No shared database or physical device was touched.

## 2026-11-11 Phase D — local release-readiness gate

- Google native provider **BLOCKED**: pinned Flutter `google_sign_in` 7.2.0 only accepts nonce at `initialize()`, not `authenticate()`. Node requires a fresh challenge nonce for each proof. The UI injects no real provider; mock OIDC is strictly test-only. No real Google/Firebase access or OAuth config change.
- Security characterization remains: Google login/link/transfer separate; email collision cannot auto-link; transfer overlap is zero business mutation; recovery requires fresh Google proof plus recovery key; proof/replay/session binding, concurrency and redaction have local tests from Phase B/C2. This is not a real-Google or physical-device security sign-off.
- Test-only `backend/test/support/n06_ui_harness.ts` cleanup now deletes groups owned by its three unique synthetic accounts before deleting those accounts, avoiding the observed creator FK ordering failure. It does not target other owners' groups. TypeScript typecheck PASS; PostgreSQL reproduction and full Node 24 regression of this latest change remain pending, so no new full-suite PASS is claimed for Phase D.
- Flutter Firebase dependency/source/native/test removal inventory and explicit hold/replacement mapping: see `../chia-tien-app/docs/NODE_ONLY_CUTOVER_AUDIT.md` in the sibling repository. No Firebase file was deleted; artifact gate remains FAIL. N-07 remains **PARTIAL**. Product Owner decision needed for the nonce-aware direct Google adapter/protocol before release work; migration and device acceptance remain separate blockers.

Phase D test results on latest source: TypeScript typecheck PASS; 27/27 backend unit/config/golden-fixture tests PASS. The test-only harness FK cleanup was reproduced with a synthetic owned group on isolated PostgreSQL 18; after clean shutdown, both probe group and harness active account count were zero. The full Node 24 backend suite did **not** complete: `events.integration.test.ts` stayed active in both default and serial modes and the runs were stopped, so the prior 129/129 Phase C2 result is **not** claimed for this change. Flutter analyze PASS; fresh fixture-backed full Flutter 405/405 PASS, 0 FAIL/SKIP. No simulator rerun because Phase D changed only the backend test harness and documentation. The harness stopped cleanly, then the dedicated Phase D PostgreSQL container and anonymous test volume were removed; shared DB and Turtle were untouched. Full backend hang remains a test blocker to investigate before Phase D regression can be called PASS.

## 2026-11-11 Phase D1 — SSE test hang root cause and closure

- Reproduced on a fresh, isolated PostgreSQL 18 test cluster with migrations 001–011. `events.integration.test.ts` passed its first seven SSE checks, then `lost PostgreSQL pool socket reconnects and SSE resumes durable event` failed at `assert.ok(adminUser)` because `TRIPI_MIGRATION_ADMIN_USER` was missing. The assertion ran **after** `otherApp.listen()` but **before** its `try/finally`. The open Fastify listener made the Node test process stay alive despite the failed assertion. This is a test setup/teardown bug plus missing test admin environment, not evidence of an SSE runtime, database, or authorization regression. The before-fix run reported the failing subtest but required interruption to exit.
- Changed only `backend/test/events.integration.test.ts`: validate both migration-admin environment values before creating listener/pools; start the listener inside `try`; close any acquired SSE stream before `otherApp.close()`; and end both PostgreSQL pools in `finally`. Assertions for socket termination, reconnect and SSE event are unchanged. `--test-timeout=20000` was used only as a bounded diagnostic, never to turn a hang into PASS.
- With credentials for this disposable test DB, standalone SSE test **10/10 PASS and exited**; three further consecutive runs each **10/10 PASS and exited**. Full Node **v24.22.1** `npm test` against PostgreSQL 18: **129 PASS, 0 FAIL, 0 SKIP**, including **21/21** accounting golden vectors. The full suite includes SSE alongside the other integration tests. TypeScript build PASS. Afterward no `events.integration.test.js` process remained, and `pg_stat_activity` showed no idle test connection (only the inspection query).
- No backend runtime, SSE authorization, session revocation, accounting, PAID, CAS, migrations, or production config changed. Local review found no new P0/P1 security defect; existing SSE authorization/redaction tests passed in the full suite. No Google/Firebase network, deploy/cutover/commit/push, shared DB, or Turtle activity. Direct Google adapter remains BLOCKED pending a safe fresh-nonce native integration; local plugin inspection still shows nonce at `initialize()` but not `authenticate()`. Do not activate a real provider or fixture in release.
- Cleanup: removed only `tripi-n07-d1-db` and its anonymous PostgreSQL test-data volume after verifying its identity; the volume's fake records are not recoverable. Confirmed no matching container or SSE test process remained. Shared PostgreSQL was untouched.

## N-07 one-pass Node-only continuation — interim evidence

- Flutter added a local direct-Google platform adapter that initializes the pinned Android/iOS platform plugin with a fresh Node nonce before each interactive authentication and serializes attempts. Three mock-platform tests PASS. It is **not** connected to the default app/release until OAuth client configuration and real native behavior are approved and verified. No real Google/Firebase endpoint was called.
- Latest Flutter analyze PASS; fixture-backed full Flutter **408/408 PASS, 0 FAIL/SKIP** against an isolated PostgreSQL 18 test DB. iOS Simulator debug build and Android debug APK build PASS. Artifact cleanliness FAIL: 12 Firebase-named iOS frameworks and 19 Firebase/Firestore-named Android APK entries remain. `NODE_ONLY_CUTOVER_AUDIT.md` in the Flutter repo maps 41 Firebase-importing tests to candidate Node/pure replacements; none was deleted to reduce test count.
- The latest backend full Node 24/PostgreSQL 18 evidence remains D1 **129/129 PASS, 0 FAIL/SKIP**, including 21/21 golden vectors; this continuation changed no backend source. The one-pass Node-only cutover is **not complete**: native Google acceptance, complete UI/assertion parity, Firebase source/dependency removal and clean release artifacts are still open. No deploy/cutover/commit/push or Turtle operation.

Follow-up fixture cleanup finding: after simulator Guest→Google transfer/recovery, harness shutdown first failed on `account_transfers_target_uid_fkey`; group-only cleanup was insufficient. The test-only harness now uses a transaction to delete only groups owned by its unique synthetic accounts, detach their linked Members in others' groups without changing Member IDs/history, remove only their own memberships and transfer/challenge references, then delete those synthetic accounts. iOS fixture transfer/recovery **2/2 PASS**, harness shutdown exit 0; Android fixture UI **2/2 PASS**. Full backend Node 24/PostgreSQL 18 on this latest harness source **129/129 PASS, 0 FAIL/SKIP**, including 21/21 golden vectors. No production backend route, schema, or accounting changed. The disposable test DB/volume and Android Emulator started for this run were removed; data in that disposable volume is not recoverable.

## 2026-11-12 Node-only continuation

- Added a membership-authorized, read-only `GET /v1/groups/{groupId}/invites` endpoint. It returns an active non-expired invite or 404; opening Share no longer implicitly rotates/revokes the prior QR. Only explicit POST rotates. The OpenAPI contract and HTTP/PostgreSQL test prove outsider denial, stable reopen, 24-hour expiry semantics and old-token revocation after rotation. No invite token format or accounting rule changed.
- Added global API response headers (`nosniff`, `no-referrer`, `DENY` framing and no-store on `/v1`) with HTTP assertions. No auth bypass, secret or token logging was introduced.
- On a fresh isolated PostgreSQL 18 database with unchanged migrations 001–011, Node v24.22.1 full `npm test`: **131/131 PASS, 0 FAIL, 0 SKIP**, including **21/21** golden accounting vectors. TypeScript build/typecheck PASS. The Flutter companion report is `../chia-tien-app/docs/NODE_ONLY_CUTOVER_AUDIT.md`; source Firebase removal and artifact cleanliness are still pending. No real Google/Firebase network, Turtle, deploy, cutover, commit or push.

## 2026-11-13 final-source local/test gate

- The companion Flutter repo removed Firebase Auth, Firestore, Functions, App Check and Core runtime packages/source/bootstrap and native Google Services/Firebase plist references. The Firebase deployment files and legacy Functions directory were moved to local Trash for recovery. No cloud deployment/data operation occurred. The default Flutter entrypoint is Node-only.
- Latest backend Node 24/PostgreSQL 18 full regression on a dedicated disposable container: **131/131 PASS, 0 FAIL/SKIP**, including **21/21 golden vectors**. Latest fixture-backed Flutter full suite on a separate fresh test database in that container: **299/299 PASS, 0 FAIL/SKIP**; `flutter analyze --no-pub` PASS. The first post-UAT Flutter rerun against a reused fixture database got real HTTP 429 rate-limit responses. Limits were not weakened; a clean database/harness rerun passed. PostgreSQL migrations 001–011 and accounting logic were unchanged.
- iPhone 15 Simulator: Google fixture login/link/transfer/recovery **2/2 PASS**, Guest→Expense/Edit/Delete→PAID→secure-session-restore **1/1 PASS**. Pixel 7 Android Emulator: same **2/2** and **1/1 PASS**. An initial iOS accounting UAT bootstrap failure was test-session contamination: Keychain retained a synthetic session whose backend account was already cleaned. The test fixture now clears only its own secure session before/after the case; no production vault behavior changed. Android Emulator initially booted offline, then a clean headless cold boot yielded a connected device and all targeted UAT passed. These are simulator/fixture results, not real Google or physical-device acceptance.
- Android debug APK and iOS Simulator debug build PASS. Dart imports/lockfiles, Android APK ZIP and DEX scan, generated plugin registration, and iOS app framework-name scan found no Firebase Auth/Firestore/Functions/Firebase App Check runtime. `AppCheckCore.framework` remains solely as a declared transitive dependency of retained GoogleSignIn 9.2.0; do not misclassify it as the removed FlutterFire App Check plugin. Production HTTPS endpoint and real Google native proof still require approval and live test credentials.
- Security coverage on this source: backend HTTP/PostgreSQL tests exercise IDOR, membership, quota, transfer overlap zero mutation, proof/recovery replay, session/SSE revocation, CAS/idempotency, PAID immutability, logger redaction and security headers. No new P0/P1 was established in local testing. This is not a claim of external penetration testing or production-readiness. UI/coach-mark visual parity and authorized legacy-data migration still lack complete acceptance.
- Cleanup: stopped both loopback fixture harnesses; removed only the dedicated `tripi-n07-final-20261113` PostgreSQL 18 container and its anonymous volume containing synthetic data, including the separate clean Flutter test database. The removed fake data is not recoverable; shared PostgreSQL, Turtle, Firebase and Google were untouched. Stopped only the Android Emulator launched for this run. No deploy, cutover, commit or push. **N-07 remains PARTIAL** pending real Google, full UI/physical acceptance and production migration/hosting decisions; do not open N-08.

### 2026-11-13 companion Flutter follow-up

- Node UI now reuses the pure-Flutter coach-mark/help components for Home, group, expense, settlement and profile, including device-local completion and explicit replay. Node widget shell tests **13/13 PASS**; iPhone 15 Simulator and Pixel 7 Android Emulator coach-mark Guest/bootstrap/navigation/replay UAT each **1/1 PASS**. Google fixture login/link/transfer/recovery on the latest Flutter source passed **2/2 on each simulator**. The Android fixture had an intermittent assertion immediately after group creation because an SSE-triggered Home refresh superseded the test's refresh; the test now waits for the exact canonical group in Home, never repeats the create mutation. Targeted rerun passed.
- Latest Flutter fixture-backed full regression on a fresh PostgreSQL 18 test database: **301/301 PASS, 0 FAIL/SKIP**; `flutter analyze --no-pub` PASS. Android debug APK and iOS Simulator debug build PASS. The backend source/API/migrations were not changed by this UI follow-up; the latest backend source regression remains Node 24/PostgreSQL 18 **131/131 PASS**, including **21/21** golden vectors. No result from before the Flutter UI changes is used as Flutter acceptance evidence.
- The Firebase-test mapping ledger now lists all 39 baseline scope items in `NODE_ONLY_CUTOVER_AUDIT.md` and explicitly labels the residual UI/physical/real-Google gaps. Fixture tests do not prove real Google OAuth. N-07 remains **PARTIAL**; production cutover is **NOT READY**.

Final local hygiene for this follow-up: stopped the loopback Node fixture harness cleanly, verified the exact dedicated PostgreSQL container identity, then removed only `tripi-n07-coach-20261113` and its anonymous volume. Its three `tripi_test_*` databases contained synthetic test data only; that data is not recoverable. The Android Emulator started for this run was stopped through ADB. No matching harness process or dedicated container remained. Shared PostgreSQL, Turtle, Firebase and Google were untouched. Latest explicit Android APK/iOS Simulator build and fresh artifact scan on the final source passed; `flutter analyze` and 301/301 fixture-backed tests passed. Node backend source did not change after its 131/131 Node 24/PostgreSQL 18 regression.

### 2026-11-13 Home group-card follow-up

- `/v1/home` now returns read-only per-group total expense, pending transfer total and active Member count for groups already authorized by membership. OpenAPI defines an additive `HomeGroup` response; no accounting mutation, PAID/PENDING rule, quota, revision or migration changed. Flutter displays group member count and full server-derived VND instead of exposing the technical accounting revision on group cards. A 320px/1.6 widget test and Flutter HTTP/PostgreSQL test cover this, including an amount above JavaScript's safe-integer range.
- Targeted backend business/OpenAPI tests **15/15 PASS** on isolated PostgreSQL 18.6. Full backend Node **24.22.1** / PostgreSQL **18.6** on a fresh test database: **131/131 PASS, 0 FAIL/SKIP**, including **21/21** unchanged golden vectors and migration/backup tests. The first full run without migration-admin environment failed the backup/migration fixture precondition; a separate Node 22 run on a reused DB hit the real registration rate limit. Neither result was treated as a product failure or a PASS; final Node 24 run used a fresh DB with the required isolated admin. An offline temporary local image combined cached Node 24 and PostgreSQL client binaries for the full suite; its temporary Dockerfile/wrapper were removed from source after verification.
- Flutter fixture-backed full suite on a separate fresh database: **302/302 PASS, 0 FAIL/SKIP**. `flutter analyze --no-pub` PASS; Android debug APK and iOS Simulator debug builds PASS. No Google/Firebase live access, physical device, production/shared PostgreSQL, deploy, cutover, commit or push. N-07 remains **PARTIAL**; production cutover **NOT READY** pending the documented live identity, hosting and migration decisions.
- Cleanup: the loopback fixture harness exited 0. Removed only `tripi-n07-home-20261113`, its anonymous PostgreSQL volume containing synthetic test data, and the temporary offline Node 24 test image; the synthetic data is not recoverable. Shared databases, Turtle and external services were untouched.

### 2026-11-13 final local/test acceptance companion

The Flutter companion added a real Node HTTP/PostgreSQL Home-group-card simulator test: iPhone 15 Simulator **1/1 PASS**, Pixel 7 Android Emulator **1/1 PASS** for zero/multiple Members, multiple Expenses and >JavaScript-safe VND, edit/delete, SSE canonical refetch, synthetic 320px/1.6, and session restore. Coach/Help replay **1/1 per platform**, accounting/PAID/secure-restore **1/1 per platform**, and mock-Google tab/profile/theme/link/transfer/recovery **2/2 per platform** on the final source. A coach simulator test was corrected to wait for the existing bubble's measurement frame before tapping; no production behavior changed. The 39 legacy Firebase test scope items are mapped in `NODE_ONLY_CUTOVER_AUDIT.md`, with live migration/physical/real-Google gaps kept separate.

The backend source, OpenAPI, SQL and accounting vectors were unchanged after the fresh Node **24.22.1** / PostgreSQL **18.6** **131/131 PASS** (21/21 golden vectors); that source-valid run was not repeated. Latest Flutter fixture-backed full suite on a separate fresh test database **302/302 PASS, 0 FAIL/SKIP**, analyze PASS, Android debug APK PASS, iOS Simulator build PASS; Firebase runtime artifact scan clean with GoogleSignIn's transitive `AppCheckCore` explicitly distinguished. The normal-size iOS Home screenshot was reviewed; synthetic 320px asserts actual Flutter view width/scaler and no overflow, not a misleading physical screenshot. No new local P0/P1 was established. Firebase-free local/test codebase **PASS**; real Google **BLOCKED by no-live-access constraint**; production cutover **NOT READY**. N-07's broader production migration status remains PARTIAL.

Final local cleanup: both loopback harnesses exited; only the dedicated `tripi-n07-final-uat-20261113` PostgreSQL container and its anonymous volume containing synthetic data were removed, and only the Pixel 7 Emulator started for this run was stopped. That synthetic DB is not recoverable. Pre-existing/shared PostgreSQL, iPhone Simulator, Turtle and external services were untouched. No deploy, cutover, commit or push.

### 2026-11-13 dual-simulator continuation

An isolated PostgreSQL 18.6 container (migrations 001–011 unchanged) and Node 24.22.1 loopback fixture API served iPhone 15 Simulator and Pixel 7 Emulator. Cross-client Node API integration on both simulators passed **1/1 each** for distinct Guest accounts, invite join, SSE Expense create/edit/delete, stale-revision CAS rejection, PAID history and reverse PENDING. The host created the invite group; this is not a claim that all cross-device actions were tapped through Flutter UI. Before later standalone lifecycle tests, a PostgreSQL query confirmed zero remaining groups, active Members, Expenses, Settlements and guest quota slots after cross-scenario cleanup.

Flutter simulator matrix: iOS Guest/accounting/PAID/secure restore, Home card, coach/Help, lost-response/SSE, transfer recovery and email/Google fixture UI passed (**5 + 4** cases); Android equivalents passed after a bounded restoration-snapshot test-harness fix (**5 + 4** cases). Android OS-level background/foreground refresh and revoked-session tests passed **2/2**. A new Android OS Wi-Fi+data outage case passed **1/1**: `10.0.2.2` became unreachable, app observed network failure without losing Guest session, and after network restoration canonical refetch plus SSE observed a peer mutation. The first outage attempt had a test-only double-dispose in teardown, fixed before the passing rerun. No backend production code changed.

Final `flutter analyze --no-pub` PASS; fresh-database, serial fixture-backed Flutter suite **302/302 PASS, 0 FAIL/SKIP**. Android debug APK and iOS Simulator debug build PASS. Firebase runtime APK ZIP/DEX/iOS framework scan clean except GoogleSignIn's transitive `AppCheckCore.framework`, which is not FlutterFire. The backend source remains unchanged since the latest Node 24/PostgreSQL 18 **131/131 PASS** including **21/21** golden vectors; per the UAT requirement, a new full backend run was not needed. Test API log scan found no bearer/refresh/recovery/password/ID-token pattern. See the Flutter companion `docs/NODE_ONLY_CUTOVER_AUDIT.md` for the per-platform evidence matrix and unverified cases.

N-07 dual-simulator UAT remains **PARTIAL**: cross-client scenario is API-driven rather than full UI choreography; optical QR, iOS OS outage and force-stop/relaunch were not verified in this run. No real Google/Firebase or production cutover was attempted. Production readiness remains **NOT READY**.

### 2026-11-15 dual-simulator gap closure companion

Flutter added a separate UI-driven cross-device test and loopback-only coordinator: Android UI created the group/invite/Expense and marked PAID; iOS UI previewed/confirmed join and edited the Expense. Both simulator processes **PASS 1/1**, with distinct Guest accounts on the same isolated Node 24/PostgreSQL 18 backend, SSE updates and canonical HTTP snapshot assertions. OS `splitvibe://join` delivery via `simctl openurl` and Android VIEW intent also **PASS 1/1 per platform**, proving preview-before-confirm and post-confirm membership. This supersedes the previous cross-UI/deep-link gap, not the separate optical QR camera requirement.

iPhone 15 Simulator actual Home/background/foreground tests **2/2 PASS** (refresh and revocation); Android had already passed those cases. Guest logout followed by OS terminate/force-stop and relaunch **PASS 1/1 per platform** using `flutter drive --keep-app-running`. Lost-response trusted-transfer recovery survived iOS separate process relaunch **PASS 1/1**. Android's initial separate-build attempt was **FAIL/infrastructure**: `INSTALL_FAILED_INSUFFICIENT_STORAGE` caused Flutter to uninstall the test app and erase its recovery key. The corrected test-only `auto` mode ran prepare and recovery in one installed binary across `am force-stop`/direct relaunch; its new process logged `N07_PROCESS_RECOVERED` and `All tests passed` (**PASS 1/1**). No backend transfer/auth/PAID code changed. The driver can return exit 0 despite an in-app `[E]`, so acceptance used in-app markers, not shell status alone.

Latest Flutter fixture-backed full suite on a new database **302/302 PASS, 0 FAIL/SKIP**; `flutter analyze --no-pub` PASS; Android debug APK and iOS Simulator debug build PASS. Node 24 golden fixture test **23/23 PASS**, including the unchanged **21/21** vectors. Backend runtime/source/SQL was unchanged; latest source-valid full backend Node 24/PostgreSQL 18 result remains **131/131 PASS** and was not needlessly rerun. APK ZIP/DEX and iOS framework artifact scan remains free of Firebase runtime, except GoogleSignIn's `AppCheckCore` transitive framework. No fixture API log match for token/password/recovery/invite-link patterns. Optical QR and iOS OS-level network interruption remain **NOT VERIFIED**; real Google, physical devices and production migration remain separate gates. N-07 local/test **PARTIAL**, production **NOT READY**.

The two local fixture APIs were stopped; only the `tripi-n07-ui-db-20261115` container, its identified anonymous volume and dedicated network were removed. That volume held only synthetic test records and is not recoverable. The Pixel 7 Emulator started for this run was shut down. The pre-existing iPhone 15 Simulator, two older PostgreSQL containers, Turtle and all external services were left alone. No deploy, commit or push.

### 2026-11-16 Firebase-free finalization companion

The backend source, SQL migrations 001–011, OpenAPI and golden fixtures were not changed. A fresh Node 24 run of compiled unit/config/asset tests passed **27/27**, including **21/21** unchanged accounting vectors. A fresh Linux-container TypeScript build could not use the mounted macOS `node_modules` binary (`@typescript/typescript-linux-arm64` absent); this is a toolchain mismatch, not a passing full regression. Latest source-valid isolated PostgreSQL 18 full backend regression remains **131/131 PASS** from the preceding run and was not rerun here. No shared/test PostgreSQL container was started, stopped or altered in this audit.

Synthetic migration tooling still has manifest/checksum, dry-run/quarantine, legacy UID collision, idempotent re-import, reconciliation and rollback tests. No Product Owner-designated Firebase source project or read-only credentials were supplied, so no live export/backup or import occurred; real-data migration remains **BLOCKED**, and historical synthetic DEV data policy must not be generalized to user data. The Flutter companion report contains fresh direct-SDK/import, Android APK, iOS Simulator framework and generated-registrant scans: Firebase-free debug codebase **PASS** with `GoogleSignIn`'s transitive `AppCheckCore` distinguished. Real Google test account/client IDs were not provided; Google live authentication is **BLOCKED**, not inferred from fixtures. Optical QR, iOS OS outage and physical UAT remain unverified. Backend/production cutover **NOT READY**; N-07 **PARTIAL**. No deploy, cutover, commit or push.

### 2026-11-16 final engineering closure (supersedes audit-only status above)

**Bug found and fixed:** `reconcileLegacyFixture()` previously compared counts and accounting values but could return `[]` after tampering with account profile, Group name/icon, a removed Member's `last_known_name`, or Guest quota slot. A new PostgreSQL integration subtest first failed with an empty issues list, then passed after extending exact-value reconciliation in `backend/src/legacy_import.ts`. Only `backend/src/legacy_import.ts` and `backend/test/legacy_import.integration.test.ts` changed in backend source/tests. No migrations 001–011, accounting implementation, golden vectors or API contract changed.

On a dedicated PostgreSQL **18.6** test container, targeted synthetic migration test passed **8/8**. Pinned TypeScript compiler typecheck/build passed on macOS. Fresh compiled final source ran under Node **24.22.1** against a fresh isolated PostgreSQL database: full backend **132/132 PASS, 0 FAIL/SKIP**, including **21/21 golden vectors**. An earlier full attempt against a reused DB failed on genuine HTTP 429 registration rate limiting; it was not counted as PASS and no security limit was weakened. Offline Linux Node 24 compilation of pinned TypeScript 7 was unavailable because its Linux ARM64 compiler tarball was not cached; the Node 24 runtime/full PostgreSQL result is real, while Node 24-hosted compilation remains unclaimed.

The operator handoff is `docs/N07_MIGRATION_OPERATOR_CHECKLIST.md`: source designation, read-only backup, approved export mapping, checksum/dry-run/quarantine, isolated import, exact reconciliation and rollback stop conditions. Current importer is **synthetic-only** and must not be misrepresented as a raw Firebase export importer. No real Firebase project was designated or accessed. Google real OAuth, physical/optical QR, iOS OS outage, production HTTPS/hosting and data cutover remain separate owner-gated items. Flutter source was unchanged; its source-valid analyzer/build and fixture-backed 302/302 evidence are in the companion report. No deploy/cutover/commit/push; no shared DB or Turtle was touched.

Final hygiene: removed only `tripi-n07-closure-20261116`, its identified anonymous PostgreSQL volume containing two fake test databases, the dedicated `tripi-n07-closure-net-20261116` network, the temporary offline Node 24/PostgreSQL-client image and the temporary `/tmp/tripi-n07-node24-1zlvZO` build copy. Synthetic records in the removed volume are not recoverable. Pre-existing containers, databases, simulators, devices and cloud services were not altered.

### 2026-11-18 canonical local BE stack

`backend/compose.n03.test.yaml` now publishes PostgreSQL 18 and Node 24 API on host loopback only (`127.0.0.1:55439` and `127.0.0.1:18088`). On Docker Desktop, the previous `internal: true` network prevented those published ports from functioning; the local/test bridge network plus loopback binds fixed it. The unchanged migration service applied/checked 001–011 successfully. `tripi-n03-test-db-1` and `tripi-n03-test-api-1` are healthy; `GET /health/ready` returned `{"status":"ready","migrationVersion":11}`, and the host connected as the non-superuser runtime DB role.

The API image `tripi-node-api:local` was assembled offline from the latest local TypeScript build and cached Linux runtime dependencies; no registry fetch, Firebase, Google or production deployment occurred. `up --no-build` deliberately uses that image; source edits require a new image. The local-only credential file `backend/.env.local` is Git-ignored with mode `600`. Commands, stop/restart and volume safety are in `docs/BACKEND_RUN_LOCAL.md`.

On 2026-11-22, the owner supplied public OAuth client IDs for local Google acceptance. The Web/server ID is in Git-ignored `backend/.env.google.local`, loaded only by the API service; the shared `.env.local` database credentials were not changed. The canonical API image was overlaid offline with the current compiled Node source (previous image kept as `tripi-node-api:pre-google-20261122`) and only the API container was recreated; PostgreSQL remained running and `/health/ready` returned migration version 11. The API process has a configured audience, and a container-side fetch of Google's public JWKS returned non-empty keys. No Google user token, client secret, Firebase service, or production system was accessed. Real interactive Google login/link/transfer is **not yet accepted**; it requires a test user to complete native sign-in and verify Android OAuth package/SHA and consent-screen access.

Removed only four explicitly identified **stopped Tripi test containers** (`tripi-n07-phaseb-20261110`, `tripi-n07-phasea-20261109`, `tripi-n07-identity-20261102`, `tripi-checkpoint-b-test-db-1`). Their pre-existing volumes—including the named `tripi-checkpoint-b-test_pgdata`—were preserved because their contents were not authorized for deletion. No container from another project was changed. This local stack is not a production backend or a new N-07 acceptance result.

### 2026-11-21 direct Google runtime wiring (local/test)

`backend/src/google_jwks.ts` now loads Google's fixed JWKS endpoint when `TRIPI_GOOGLE_SERVER_CLIENT_ID` is configured, refreshes cached keys, and returns no trusted keys after cache expiry or a failed initial fetch. The signed-token verifier and nonce/subject/account-linking/transfer routes remain unchanged. The Compose API service passes the optional server client ID; an absent ID leaves Google routes fail-closed. Config and JWKS unit tests pass under Node 24 (7/7 targeted including existing OIDC tests). No real Google token or account was used.

On a disposable PostgreSQL 18 Compose project, Google HTTP, trusted-transfer, JWKS, OIDC and config tests passed **18/18 under Node 24** against the latest compiled source mounted into the existing Linux runtime image. This includes a new HTTP assertion that Google challenges return 503 when signing keys are unavailable. The disposable project and its synthetic volume were removed; the canonical `tripi-n03-test` stack was untouched. A host `npm test` attempt was **not valid regression evidence** because the shell resolved Node 20, causing native `argon2` SIGSEGV, and its migration harness lacked `TRIPI_MIGRATION_ADMIN_USER`. An offline build-stage image attempt could not fetch the uncached Linux `yaml` package; therefore a fresh full Node 24 suite on this source is still pending, not claimed as PASS. The canonical API container has not been rebuilt or reconfigured to use the new Google runtime.

**Real Google remains blocked on configuration:** the checked-in iOS plist has no `CLIENT_ID`/`REVERSED_CLIENT_ID`, and Android `google-services.json` has no OAuth clients. A previous reversed URL scheme is not proof of a current authorized client. The owner must provide/review iOS native client ID, Android OAuth registration and a Web/server client ID whose value is used by both Flutter `TRIPI_GOOGLE_SERVER_CLIENT_ID` and backend `TRIPI_GOOGLE_SERVER_CLIENT_ID`. Do not use fixture IDs. The default Flutter `lib/main.dart` still starts the legacy Firebase flow; the Node UI requires `-t lib/main_node.dart` plus an approved local test endpoint. Therefore no real Google login is claimed or automatically enabled on the default app.

## 2026-11-23 — Home metric parity slice (not full UI acceptance)

The old Flutter Home shows an expense count alongside the pending-settlement
count and the latest expense title per group. `/v1/home` already matched the
old multi-group amount scope but did not return `expenseCount` or
`lastExpenseTitle`. The Node API now reads both from accessible groups in the
same read-only repeatable-read transaction, exposes them in OpenAPI, and the
Node Flutter UI reuses the original hero/group-card/action widgets.
Fastify/PostgreSQL business integration passed 14/14,
OpenAPI HTTP contract passed 1/1, Node TypeScript typecheck/build passed, and
the existing 21 accounting golden vectors passed in the test container. A
full backend suite attempt in the running API container is **not** a valid
PASS: migration/backup tests require a separate migration-admin test role,
and that image retained obsolete compiled tests. No accounting formula,
migration, Firebase data or production service was changed. UI parity remains
incomplete and no cutover is authorized.

## 2026-11-26 — fresh isolated full regression and Flutter handoff

An isolated PostgreSQL 18.6 container with a distinct test database and
non-superuser runtime role passed migrations 001–011. The current backend
TypeScript compiled, and the full compiled test suite ran under Node
24.22.1 with PostgreSQL 18.6: **131/131 PASS, 0 FAIL/SKIP**, including all
**21/21** accounting golden vectors. The separate Flutter fake-mail/HTTP
fixture harness ran the three previously opt-in tests **3/3 PASS**; full
Flutter fixture-backed tests passed **429/429, 0 FAIL/SKIP**. Native-renderer
group/member/expense/payment integration passed on Pixel 7 Emulator and
iPhone 15 Simulator against the isolated API. No backend runtime, migration,
security policy or accounting source was changed here.

The pre-existing loopback Node API on port 18088 remains healthy and already
has the owner's Web/server Google OAuth audience configured. Plain iOS debug
`flutter run` now presents the enabled Google action; real login/link/transfer
still awaits a Product Owner-operated test account and callback observation.
These local tests do not approve production cutover. The older paragraphs
above are historical checkpoints, not latest regression results.

The disposable `tripi-nov26-accept-db` container and its anonymous volume
containing only synthetic UAT records, the port-18089 fixture process, and
two temporary test images were removed after acceptance. The canonical
port-18088 API/PostgreSQL pair was left running for the real Google handoff.
