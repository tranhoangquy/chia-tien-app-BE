# N-00 inventory and Node.js port checklist

Trạng thái: N-00 đã dọn runtime Dart. N-01 có HTTP/auth/session/authorization; N-02 đã thêm business HTTP APIs và 21/21 golden parity TypeScript, chạy với PostgreSQL test thật. Flutter vẫn là implementation tham chiếu và đang chạy Firebase.

## Tài sản giữ nguyên

- `backend/migrations/001_initial_schema.sql`, `002_cross_document_guards.sql`, `003_auth_rate_limits.sql`: schema, deferred guards, PAID immutability, guest quota và auth rate limit.
- N-02 bổ sung `004_idempotency_records.sql` riêng; không sửa checksum/constraints của 001–003.
- `backend/tool/migrate.sh`, `migrate_one.psql`, `setup_test_runtime_role.sql`: runner chỉ dùng Bash/psql, kiểm tra DB thật, checksum, advisory lock và role runtime riêng.
- `backend/compose.test.yaml`: PostgreSQL 18 Alpine trên loopback; không chứa dữ liệu thật. `backend/.env.example` chỉ chứa placeholder và giữ lại.
- `backend/test/*.sql`: constraints/triggers, migration failure, quota concurrent; bảo toàn byte-for-byte. SHA-256 của 13 file liên quan ở `backend/test/fixtures/preserved-assets.v1.json`.
- `backend/openapi.yaml`, `docs/BACKEND_DATA_MODEL.md`, `docs/FIREBASE_MIGRATION_PLAN.md`, `docs/FIREBASE_REMOVAL_AUDIT.md`, `docs/BACKEND_API_CONTRACT.md`: contract, schema, nguồn đối chiếu và kế hoạch dữ liệu. Chỉ chỉnh trạng thái tài liệu để phản ánh N-00.
- `docs/BACKEND_TEST_REPORT.md`: giữ **bằng chứng lịch sử Dart**, ghi rõ không áp dụng cho Node.

## Dart Backend được gỡ tại N-00

HTTP entry point: `backend/bin/server.dart`. Runtime ở `backend/lib/src/`: `api_failure.dart`, `auth_service.dart`, `authorization_service.dart`, `backend_config.dart`, `crypto_support.dart`, `http_api.dart`. Proof Dart/Flutter: `backend/proof/domain_parity.dart`. Dart tests: `backend/test/auth_http_integration_test.dart`, `authorization_integration_test.dart`, `backend_config_test.dart`, `health_ready_failure_test.dart`. Dart config/lock: `backend/analysis_options.yaml`, `pubspec.yaml`, `pubspec.lock`; cache `.dart_tool` và file build chỉ do Dart tạo. Không giữ bản source Dart thứ hai trong backend.

## Business và security matrix phải port ở N-01

Từ Dart tests cũ, viết lại bằng Fastify HTTP + PostgreSQL thật; không coi kết quả cũ là PASS:

1. Health live độc lập DB; ready chỉ 200 khi kết nối DB và có đủ migrations 001–003, còn DB xuống thì 503 `not_ready`.
2. Guest bootstrap tạo UID server cấp, session opaque; body sai 422, body >16 KiB 413; 30 request/15 phút mỗi địa chỉ rồi 429.
3. Register từ Guest giữ chính UID, tách `profile_name` với Member.name; trùng email 409, Guest sessions cũ bị thu hồi; password 12–256 ký tự, myName trim và tối đa 120 ký tự.
4. Existing login phải xác minh password trước kiểm tra Guest có business data. Sai password trả `invalid_credentials`, Guest còn nguyên. Guest không data có thể switch account. Guest có data khi transfer chưa có trả `guest-transfer-unavailable` sau password đúng, không mutation. Same-group conflict của trusted transfer thuộc chức năng sau, phải dùng hai principal được xác thực và zero mutation trước khi báo thành công.
5. Password change cần current password, thu hồi những session khác; logout thu hồi current; access hết hạn/revoked bị 401. Refresh token xoay vòng một lần, replay bị 401; hai concurrent refresh với một token: đúng một thành công.
6. Rate limit login/register/password 5 lần/15 phút; email key trim/lowercase, tối đa 254 ký tự. Không log password, bearer/refresh token, invite token hoặc PII thô.
7. Token access/refresh là chuỗi ngẫu nhiên; DB chỉ lưu SHA-256 hash. Argon2id theo tham số đã dùng ở Dart proof: m=19456 KiB, t=2, p=1; benchmark/chọn encoding tương thích trước khi import credential cũ. Không giữ plaintext.
8. Auth actor phải lấy từ session; membership cho quyền đọc group, creator cho quyền xóa/ownership, Member identity chọn riêng. Membership còn nhưng memberId NULL vẫn được đọc; không tự claim theo tên. Invite token không hợp lệ không cấp access. Guest owned quota 3, join không dùng slot.
9. Config local/test fail closed, môi trường production không tự mở từ test config; runtime DB dùng role không superuser; lỗi trả `{code,message,requestId}` ổn định và không lộ secret.

## SQL, concurrency và business matrix cho N-01/N-02

- Test runner trên DB test mới, rerun/checksum mismatch, hai migration runners đồng thời; constraints/trigger và concurrent guest slot theo SQL fixtures đã giữ. Đã từng PASS với Dart local, phải chạy lại trong Node delivery.
- `backend/test/fixtures/accounting.v1.json` có **21 golden vectors**. Vectors được kiểm tra 21/21 bằng Flutter domain thật tại source HEAD `a4f76ec` và source hiện hành khớp HEAD cho các file tính toán. Output ghi VND dạng chuỗi thập phân để TypeScript N-02 xử lý bằng `bigint` kể cả >`Number.MAX_SAFE_INTEGER`; fixture không thay đổi OpenAPI wire contract.
- Vectors bao phủ rounding và participant order, số dư từ expense, settlement sparse-flow, PAID directional, PAID ID/time/name snapshot, reverse pending sau edit/delete, nhiều PAID cùng cặp, Member đã xóa còn PAID, chia lại expense khi xóa linked Member, guards không xóa payer/Member cuối, tên trùng không đổi identity và legacy ID có `/`, `:`, Unicode, khoảng trắng.
- N-02 phải chạy cùng vectors qua thuật toán TypeScript độc lập, rồi thêm HTTP/PostgreSQL transaction tests cho expense add/edit/delete, xóa linked Member giữ membership và PAID, guest quota, invite join/claim, same-group overlap. Một vector JSON được bảo toàn không chứng minh thuật toán TypeScript PASS.
- N-03 triển khai event outbox trong transaction, SSE sau commit, recheck session/access, recovery/backup và vận hành server vật lý.

## Rủi ro và quyết định sau N-02

PostgreSQL `BIGINT`, Node `bigint` và JSON decimal string đã được N-02 kiểm thử vượt `2^53-1`; Flutter adapter chưa đổi và cần review trước cutover. Chưa chuyển Firebase password hash/Google identity. CI/Linux và production runtime Node 24 chưa được xác minh. SSE/outbox, backup/restore và production hardening thuộc N-03, không được coi là N-02 PASS cho production.
