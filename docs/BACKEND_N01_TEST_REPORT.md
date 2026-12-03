# Tripi N-01 — Node.js backend local/test verification

## Phạm vi đã triển khai

Node.js 24.22.1, TypeScript strict, Fastify, `pg`, PostgreSQL 18.4 local/test và Argon2id. Runtime ở `backend/src/server.ts`; cấu hình chỉ nhận `test`/`development`, loopback host và database đúng prefix. HTTP: `GET /health/live`, `GET /health/ready`, `POST /v1/auth/guest`, `/register`, `/login`, `/refresh`, `/logout`, `PUT /v1/auth/password`, `GET/PATCH /v1/me`. Không có business HTTP routes, Google/password-reset, trusted Guest→Existing transfer, SSE/outbox hoặc production config.

Access token 15 phút, refresh token 30 ngày theo đồng hồ PostgreSQL; hai token opaque 32 byte ngẫu nhiên, PostgreSQL chỉ giữ SHA-256 hash. Password Argon2id `m=19456 KiB,t=2,p=1`. Register từ Guest giữ UID và revoke Guest sessions cũ. Login Existing kiểm tra mật khẩu trước business-data guard: Guest không data chuyển session; Guest có group trả `guest-transfer-unavailable` (503), giữ session/data, không giả lập transfer. Rate limit qua bảng 003: Guest 30/15 phút/IP, register 5/15 phút/UID, login 5/15 phút/IP+email, password 5/15 phút/UID. Auth routes trả `backend_not_ready` (503) nếu schema thiếu, checksum drift hoặc role kết nối là superuser.

Policy nền tảng dùng UID từ session: membership đọc group; chỉ creator có ownership; membership còn sau unlink Member, không auto-claim theo tên; invalid/expired/revoked invite không cấp group ID. Quota ba owned groups do slot schema/constraint bảo vệ. N-01 chưa mở create/join/delete group HTTP nên policy chưa phải API nghiệp vụ hoàn chỉnh.

## Kiểm thử thực tế

- Node 24.22.1 binary từ `nodejs.org`, checksum artifact đúng SHASUMS256 chính thức. `npm run typecheck`: PASS. `npm test` (build + full suite): **42/42 PASS**.
- PostgreSQL 18.4 Homebrew trong cluster tạm, chỉ bind `127.0.0.1:55431`, database riêng `tripi_test_n01`, role runtime `tripi_n01_app` **không-superuser**. Docker Desktop không có daemon hoạt động trong phiên này, vì vậy dùng PostgreSQL local; không dùng DB thật. Cluster test init bằng `trust` chỉ cho vòng test cục bộ, **không phải cấu hình triển khai**. Server/cluster đã dừng và hai thư mục tạm chứa DB giả + binary Node test đã được xóa sau kiểm thử (~315 MB); không xóa source hoặc dữ liệu người dùng.
- Migration 001–003 trên DB rỗng PASS, rerun PASS. Hai migration runners đồng thời PASS; checksum sai bị từ chối; migration lỗi rollback không để bảng/version. SQL regression PK/FK/check/deferred guards, Member unlink, PAID immutability, whole-group delete PASS. Hai transaction tranh slot thứ ba: đúng một commit, đúng 3 group/slot/membership, không orphan. Migrations SQL và runner không đổi byte (manifest checksum PASS).
- HTTP integration bằng Fastify và PostgreSQL thật: live/ready, DB down/missing migration, Guest bootstrap song song, register giữ UID, duplicate email, login sai/đúng, Guest có data không mutation, refresh replay/concurrency, access expired/revoked, logout, password change/revocation, rate limits, field lạ/UID giả, body 16 KiB, error không lộ stack/token. Server thực đã listen loopback, `curl /health/live` trả `{"status":"live"}`, `/health/ready` trả `{"status":"ready","migrationVersion":3}`; Ctrl+C shutdown exit 0.
- 21 golden vectors Flutter được bảo toàn, kiểm tra participant order, expense net, PAID/PENDING direction và giá trị vượt `Number.MAX_SAFE_INTEGER` bằng `bigint`. Đây **chưa** là TypeScript accounting parity; N-02 phải port thuật toán và chạy expected vectors độc lập.

## Contract, giới hạn và quyết định tiếp theo

`backend/openapi.yaml` đã ghi health/auth/profile chạy ở N-01; các path Groups/Members/Expenses/Settlements/Invites/Home/Events là planned, không có fake success. AuthResult/SessionTokens và `{code,message,requestId}` khớp runtime; `POST /v1/auth/guest` nhận request không body và từ chối UID/body tự khai. Không đổi business money contract.

Đề xuất trước N-02: cân nhắc decimal string cho VND trên JSON wire để không mất chữ số `int64` qua JavaScript; hiện OpenAPI vẫn ghi integer/int64 và chưa được đổi. Cần quyết định import Firebase password/Google identities, benchmark Argon2id trên server đích, Linux/CI verification, cơ chế cleanup `auth_rate_limits` cũ và cấu hình production/TLS/secret management. N-01 local/test không được coi là production-ready hoặc cutover-ready.

Không truy cập Firebase, không import dữ liệu thật, không deploy, không sửa Flutter production, không commit/push. Dừng review trước N-02.
