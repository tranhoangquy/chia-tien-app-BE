# Tripi N-02 — Business API, local/test

Trạng thái: **PASS local/test cho phạm vi N-02 đã kiểm thử; chưa cutover/production**. Flutter/Firebase không thay đổi. Không deploy, import dữ liệu thật, commit hoặc push. PostgreSQL 18 chạy trong cụm test riêng trên loopback; Node.js 24.22.1 ARM64 tải từ nodejs.org và SHA-256 khớp SHASUMS256 chính thức. Docker socket bị sandbox từ chối; việc kiểm thử dùng PostgreSQL local/test, không dùng Docker.

## Triển khai

- `backend/src/accounting.ts`: một implementation TypeScript `bigint` cho ordered equal split, Expense validation (input và persisted shape), expense-derived balances, exact sparse settlement, directional PAID, PENDING recompute và Member-removal redistribution. Không có Dart/Flutter runtime trong backend.
- `backend/src/business.ts`: Fastify routes cho Home, Groups/leave, Members/claim/new identity, Expenses, Balances, Settlements/mark-paid và Invites/preview/join. Actor lấy từ opaque session; group membership/creator policy, group row lock và `If-Match` revision CAS bảo vệ mutation.
- `backend/migrations/004_idempotency_records.sql`: ledger tạo group/expense. Dấu khóa còn sau khi resource bị xóa; retry muộn trả `idempotency_target_gone` thay vì tạo lại. Migrations 001–003 và constraints hiện có giữ nguyên. Readiness yêu cầu 001–004.
- JSON API dùng decimal string cho VND, Node `bigint`, PostgreSQL `BIGINT`. `accountingRevision` cũng là chuỗi. Từ chối decimal, scientific notation, JSON number, leading zero và giá trị ngoài `BIGINT`.
- `backend/openapi.yaml` cập nhật money wire, revision, Balance path, invite preview public-limited, rate limit và trạng thái SSE planned N-03.

## Routes

Đã chạy trên PostgreSQL thật: `/health/*`, `/v1/auth/*`, `/v1/me`, `/v1/home`, `/v1/groups` CRUD/leave, Members CRUD/identity claim/new, Expenses CRUD, Balances GET, Settlements GET/mark-paid, Invites create/revoke/preview/join. `/v1/events` **chưa triển khai**, chỉ là thiết kế N-03. Trusted Guest→Existing transfer, Firebase credential migration và Google identity **không triển khai ở N-02**.

## Bằng chứng kiểm thử

| Nhóm | Kết quả |
|---|---|
| 21 Flutter golden vectors qua TypeScript implementation thật | 21/21 PASS; fixture expected không sửa |
| HTTP/Fastify + PostgreSQL 18 local/test | PASS: auth boundary, group quota/ownership, create/update/delete Expense, ordered/excluded participants, PAID giữ nguyên, reverse PENDING, Member redistribution, invite join/expiry/revoke, legacy ID |
| Concurrency | PASS: cùng quota 2, hai create chỉ một thành công; cùng Member hai account claim chỉ một thành công; cùng revision hai expense edits chỉ một thành công; concurrent mark-paid giữ một `paidAt`; join lặp không duplicate |
| Precision/security | PASS: `9007199254740993` round-trip nguyên vẹn; >BIGINT/decimal/exponent/JSON number bị 422; non-member 403; không auto-claim theo tên; PAID UPDATE/DELETE trực tiếp bị DB từ chối |
| Durable idempotency | PASS: retry cùng key không duplicate; payload khác 409; retry sau group/expense deletion 409 và không resurrect |
| Migrations | 001–004 PASS trên database test; rerun/checksum/race runner PASS; 001–003 byte-identical theo manifest N-00 |
| TypeScript/OpenAPI | strict `tsc` PASS; OpenAPI YAML parse PASS, 26 paths/23 schemas; route matrix đối chiếu, `/v1/events` đánh dấu planned |
| Full suite | **76/76 PASS, 0 FAIL** bằng Node 24.22.1 và PostgreSQL test thật |

Lệnh chính: `npm run typecheck`, `npm test` trong `backend/`, với `TRIPI_ENV=test`, `TRIPI_PGHOST=127.0.0.1`, `TRIPI_PGPORT=<test port>`, `TRIPI_PGDATABASE=tripi_test_n02`, role không-superuser và `TRIPI_MIGRATION_ADMIN_USER` cho migration test. `ruby` YAML parse được dùng để kiểm tra cú pháp OpenAPI. Không dùng Firebase.

## Phát hiện và giới hạn

1. Migration 002 hiện có trigger `tripi_protect_paid_settlement()` trả `OLD` cho cả PENDING UPDATE, khiến UPDATE trực tiếp PENDING→PAID không có tác dụng. N-02 **không sửa constraint cũ**: mark-paid xóa đúng PENDING và chèn PAID cùng ID trong một group-locked transaction, giữ timestamp gốc với độ chính xác PostgreSQL. Test sequential/concurrent idempotency và PAID immutability PASS. Có thể review trigger ở migration tương lai, không chỉnh 002 đã áp dụng.
2. Nếu invite join không còn unlinked Member và Guest chưa có `profile_name`, membership được tạo với `memberId=NULL`; client phải đặt `myName` rồi gọi `/identity/new`. Không tự đặt tên hoặc claim theo tên. Flutter adapter/UX cho trạng thái này cần review trước cutover.
3. Exact sparse settlement có độ phức tạp tăng nhanh khi nhóm rất lớn; chưa benchmark/đặt limit vì không được đổi thuật toán/nghiệp vụ. Cần đo tải trước production.
4. OpenAPI đã cập nhật và parse được, nhưng chưa có schema-driven request/response conformance test tự động cho **mọi** route. Các response trọng tâm đã được integration test. Cần CI contract validation trước cutover.
5. Chỉ xác minh trên macOS ARM64 + PostgreSQL 18 local; Linux/Docker production, backup/restore, SSE/outbox, API pagination và credential migration chưa xác minh. Đây là ranh giới N-03/đợt cutover, không phải bằng chứng production readiness.
6. Flutter hiện dùng Firebase và model tiền `int`; adapter đọc/ghi decimal string và revision string phải được review/test trước khi đổi client. Không thay Flutter trong N-02.
7. Idempotency ledger 004 giữ tombstone đến khi account bị xóa; retention/archival policy và dung lượng dài hạn cần chốt ở hardening vận hành, không tự xóa khóa trước khi có quy tắc retry.
8. Một lần thử integration bằng Node hệ thống v20.17.0 (ngoài engine `>=24 <25`) bị `SIGSEGV` trước khi trả kết quả test. Tải Node v24.22.1 chính thức, xác minh SHA-256 và chạy lại: targeted/full đều PASS. Không coi lần v20 là bằng chứng lỗi nghiệp vụ N-02.

N-03 đề xuất sau review N-02: transactional outbox + SSE/session revalidation, backup/restore drill, Linux/Docker CI, contract conformance, performance/load benchmark và vận hành production. **Không tự mở N-03.**

## File thay đổi trong N-02

- Source: `backend/src/accounting.ts`, `backend/src/business.ts`, `backend/src/database.ts`, `backend/src/http.ts`.
- SQL/contract: `backend/migrations/004_idempotency_records.sql`, `backend/openapi.yaml`.
- Tests: `backend/test/accounting.parity.test.ts`, `backend/test/business.integration.test.ts`, `backend/test/migration.integration.test.ts`, `backend/test/preserved-assets.test.ts`.
- Docs: `README.md`, `docs/BACKEND_ARCHITECTURE.md`, `docs/BACKEND_API_CONTRACT.md`, `docs/BACKEND_DATA_MODEL.md`, `docs/BACKEND_LOCAL_SETUP.md`, `docs/NODE_BACKEND_PORT_CHECKLIST.md`, `docs/BACKEND_N02_TEST_REPORT.md`.
