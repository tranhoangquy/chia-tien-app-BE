# Tripi Phase 2A — Checkpoint B Dart test report (historical)

Hồ sơ lịch sử trước quyết định chuyển sang Node.js. Những PASS bên dưới chỉ áp dụng cho Dart Backend đã gỡ tại N-00; không phải kết quả kiểm thử Node. Golden vectors độc lập được bảo toàn ở `backend/test/fixtures/accounting.v1.json` và tình huống port tại `docs/NODE_BACKEND_PORT_CHECKLIST.md`.

Ngày 2026-10-23. Toàn bộ kiểm thử backend dùng PostgreSQL Docker local, database `tripi_test_checkpoint_b_v3/v4/v5` chỉ chứa dữ liệu giả. Không truy cập Firebase, không deploy, không thay Flutter production source.

| Nhóm | Kết quả thực tế |
|---|---|
| Docker/PostgreSQL | Docker Desktop 29.4.3 truy cập được bằng approval; `postgres:18-alpine` `linux/arm64`, container healthy; runtime role `tripi_test_app` không superuser |
| Migration từ DB rỗng | `001`, `002`, `003` áp dụng PASS trên `tripi_test_checkpoint_b_v4`; rerun skip đủ 3 version |
| Hai migration runner đồng thời | PASS trên DB rỗng `v5`: một runner apply, runner kia skip; `schema_migrations` = `3|3` |
| Checksum mismatch | PASS negative: checksum giả ở version 1 bị từ chối; checksum đúng đã được khôi phục trên DB test |
| Migration lỗi giữa chừng | PASS negative: division-by-zero ở version 99 rollback cả table lẫn record version |
| Schema constraints/triggers | `test/schema_integration.sql` PASS: PK/FK/unique/check, membership/member cross-group, guest ownership/slot, PAID immutability, linked Member removal giữ membership + PAID anchor, whole-group deletion; script rollback dữ liệu fixture |
| Guest quota concurrent | PASS: 2 giao dịch cạnh tranh slot 2, đúng 1 commit, 1 lỗi unique; cuối cùng 3 group + 3 slot, không orphan (`quota_concurrency_assert.sql`) |
| HTTP/auth/config/authorization | `dart test -r compact` **15/15 PASS** (auth/authorization trên PostgreSQL thật; config và DB-down readiness là unit/service test): health, Guest, register giữ UID và thu hồi mọi session Guest cũ, login yêu cầu Bearer session hiện tại, password change, logout, token expiry/revoke/replay, concurrent refresh, body validation, guest data transfer unavailable sau credential validation, no-data login, duplicate email, login rate limit, membership/creator/unresolved identity/invite boundary, config fail-closed, readiness 503 khi DB không kết nối được |
| Dart static analysis | `dart analyze` **PASS**, no issues |
| Backend runtime | `dart run bin/server.dart` PASS; HTTP `GET /health/ready` trả `200 {status:ready,migrationVersion:3}` qua loopback |
| Domain parity | Dart VM dùng package config Flutter gốc, **8/8 assertions PASS**; không nhân bản thuật toán kế toán |
| Flutter regression | `flutter analyze` **PASS**; `flutter test --reporter compact` **356/356 PASS** |
| OpenAPI | 25 paths, 20 schemas, 91 internal references từng được kiểm tra ở Checkpoint A; **chưa chạy semantic validator độc lập** trong lượt này |

Dependencies lấy từ pub.dev chính thức: `shelf`, `postgres`, `cryptography`, `crypto`, `test`; PostgreSQL image từ Docker official library. LICENSE trong pub cache: `shelf`/`postgres`/`crypto` kiểu BSD, `cryptography` Apache-2.0. Local ARM64 được chạy thật; Linux ARM64/x86_64 server build/test chưa chạy.

Lỗi SQL draft đã sửa trước khi dùng dữ liệu thật: FK `active_members.group_id` cho phép cascade khi **xóa toàn group**, còn FK tới `member_identities` dùng `NO ACTION DEFERRABLE` để giữ identity anchor/PAID khi chỉ xóa Member. Migration runner dùng advisory lock chung cho checksum + apply, từ chối environment/DB name không khớp và không in credentials. Auth đã chặn session fixation khi Guest nâng cấp bằng cách revoke mọi session Guest cũ; login existing yêu cầu Bearer hiện tại theo OpenAPI guest-first.

Hiện thực thực tế chỉ gồm auth/profile/health qua HTTP và authorization policy service. Mọi route business Checkpoint C trả `404 not_implemented`. Guest→Existing khi Guest có business data trả typed `guest-transfer-unavailable` **sau** kiểm tra mật khẩu, giữ Guest session/data; trusted transfer chưa triển khai ở backend mới. Không có Google OIDC, password reset email, Firebase bridge, SSE hoặc business API.

**Hạn chế còn lại:** shared pure-Dart domain package chưa tách, vì việc đó đòi thay Flutter production source và cần review riêng. Backend proof vẫn dùng source domain Flutter trực tiếp bằng `--packages`; server chưa gọi domain cho business API. Test hiện chưa bao phủ token refresh hết hạn theo thời gian thật hoặc Linux x86_64. Các gap này phải được bổ sung trước khi coi backend production-ready; không chuyển sang Checkpoint C chỉ vì tài liệu này.

**Verdict:** Checkpoint B local backend/auth/PostgreSQL foundation **PASS** với B-02 (tách shared domain package) được dừng theo điều kiện rủi ro và cần review trước khi mở Checkpoint C. Phương án đề xuất: tách các Dart domain/application files thuần ra package chung rồi cho Flutter/backend cùng phụ thuộc, giữ nguyên golden fixtures và chạy lại Flutter + backend parity tests; không copy thuật toán. Chưa được phép cutover hoặc chạy trên production.
