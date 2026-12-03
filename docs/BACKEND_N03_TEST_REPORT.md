# Tripi Checkpoint N-03 — báo cáo local/test

Ngày kiểm chứng: 2026-10-25. Phạm vi: backend Node.js, PostgreSQL giả, không Firebase, không dữ liệu người dùng, không deploy/cutover. **N-03 local/test: PASS; production/cutover: CHƯA SẴN SÀNG.**

## Thay đổi và migration

- `backend/migrations/005_outbox_delivery.sql` bổ sung JSONB metadata giới hạn 1 KiB cho `outbox_events` có sẵn từ 001 và bảng watermark replay. Không bật xóa/retention tự động. Migrations 001–004 không chỉnh; test checksum và migration rerun/race đều PASS.
- `backend/src/outbox.ts` ghi một event theo nhóm cùng transaction với business command. Advisory transaction lock cấp ID theo thứ tự commit giữa nhiều server; rollback không để lại event. Metadata chỉ chứa request ID. Các command nhóm, thành viên/identity, expense, thanh toán, invite/join được nối tại `backend/src/business.ts`.
- `backend/src/events.ts` cung cấp `/v1/events`: Bearer session, kiểm tra lại session và membership khi stream còn mở, group-scoped replay theo `Last-Event-ID`, 410 nếu cursor trước watermark, 422 nếu sai hoặc ở tương lai. Poll outbox đã commit mỗi giây; giới hạn 256 stream/process, đóng stream khi backpressure, revoke, hết hạn hoặc mất membership đã thấy. Client phải dùng event ID chống trùng và refetch REST snapshot; SSE không phải nguồn kế toán.
- `backend/src/http.ts`, `backend/src/database.ts`, `backend/src/config.ts`: readiness schema 005, metrics tổng hợp local/test, log lỗi đã lược thông tin, pool error handler, cấu hình Docker test tường minh. `backend/Dockerfile` chạy user `node`, `backend/compose.n03.test.yaml` cô lập network, không publish API/DB ra host. `backend/openapi.yaml` cập nhật SSE/metrics, không đổi money wire.
- Tests mới: `events.integration.test.ts`, `mark_paid_atomicity.integration.test.ts`, `backup_restore.integration.test.ts`, `contract.integration.test.ts`; benchmark `tool/benchmark_n03.mjs`. Tài liệu vận hành tại `docs/BACKEND_N03_RUNBOOK.md`; tài liệu architecture được cập nhật.

## Bằng chứng test

| Nhóm | Kết quả |
| --- | --- |
| `npm run typecheck` / `npm test` với Node 24.22.1 + PostgreSQL 18.4 local | PASS, 89/89 tests, 0 fail; gồm N-00/01/02 và 21/21 golden vectors |
| Outbox/SSE real HTTP + PostgreSQL | PASS: commit/rollback, cross-group, replay sau mất client/server, hai server đọc, cursor lỗi/quá cũ, logout/leave/expiry, Member unlink còn membership, socket DB mất rồi hồi phục, metadata không lộ secret |
| Mark PAID | PASS: trigger test làm PAID INSERT lỗi sau PENDING DELETE; transaction rollback giữ PENDING/revision/outbox, không lộ trạng thái trung gian; retry/concurrent và snapshot/immutability PASS |
| OpenAPI | PASS: mọi method/path đã công bố có route; request/response schema chạy qua chuỗi auth, groups, members/identity, expenses, settlements, invites, home; kiểm tra decimal-string VND lớn hơn `Number.MAX_SAFE_INTEGER`, revision và status 401/403. Đây là conformance sample/matrix, chưa phải fuzzing mọi tổ hợp lỗi. |
| Backup/restore giả | PASS: `pg_dump -Fc` trong lúc 20 concurrent writes, restore vào database giả rỗng; đối chiếu schema 001–005, Members/Expense/PAID snapshots/IDs/amount/paidAt/outbox; dump cắt cụt bị từ chối. Lần cuối backup 51 ms, restore 65 ms, 59,354 bytes. |
| Docker Linux ARM64 | PASS: PostgreSQL `18-alpine`, Node `24-bookworm-slim`; migration 001–005; API healthy, non-root UID 1000; HTTP group/member và SSE event thật PASS. |
| Docker Linux AMD64 | PASS dưới emulation trên macOS ARM64: image build, Node 24.22.1 x64, readiness 200, group/member 201, SSE 200 và nhận event. Chưa kiểm chứng hiệu năng hoặc vận hành trên server AMD64 vật lý. |

Lệnh chính: `npm run typecheck`, `npm test`, `node tool/benchmark_n03.mjs` (với `TRIPI_ENV=test`, DB `tripi_test_*`), `docker compose -f compose.n03.test.yaml up --build -d api`, `docker build --platform linux/amd64 ...`. Docker/API tests chỉ dùng tài khoản và nhóm giả; Docker volume test được dọn sau nghiệm thu.

## Benchmark local/test

Điều kiện: macOS ARM64, Node 24.22.1, PostgreSQL 18 local, một process, dữ liệu giả; mỗi kịch bản lần lượt 3/5, 12/20, 30/50 thành viên/khoản chi. Đây không phải capacity plan production.

| Members / expenses | Expense mutation p50 / p95 | Balances p95 | PENDING p95 | 20 GET đồng thời p95 |
| --- | ---: | ---: | ---: | ---: |
| 3 / 5 | 4.3 / 5.1 ms | 1.6 ms | 1.2 ms | 24.3 ms |
| 12 / 20 | 4.3 / 10.8 ms | 1.3 ms | 1.3 ms | 16.5 ms |
| 30 / 50 | 7.9 / 13.2 ms | 2.2 ms | 0.7 ms | 45.5 ms |

Exact sparse single-creditor: 100 iterations/scenario, p95 ≤0.1 ms; **không đại diện worst-case** của exact sparse. SSE 10 kết nối mở trong 25 ms; delivery p50 1000 ms, p95 1000.2 ms (poll 1 giây). API process RSS 73→269 MiB; CPU process user 622 ms, system 102 ms trong benchmark, không bao gồm PostgreSQL. Cần test quy mô/adversarial và đo RAM/CPU dài hạn trên phần cứng server dự kiến.

## Giới hạn và quyết định trước production

1. Chưa có mục tiêu RPO/RTO, backup off-host mã hóa, WAL/PITR, restore drill trên dung lượng thật, PC2 standby/fencing/failover. Lần restore 59 KiB chỉ chứng minh quy trình trên dữ liệu giả.
2. Chưa chốt retention outbox, replay window, xử lý idempotency tombstone/archival. Không được purge tùy tiện vì có thể làm sống lại resource đã xóa hoặc mất replay.
3. `/health/metrics` chỉ dành local/test; cần auth/reverse-proxy policy, telemetry/alerting, TLS, secrets management, deployment/rollback và load/chaos test production. Compose hiện cố ý không expose API/DB ra host.
4. Flutter vẫn dùng Firebase. Adapter decimal-string VND/revision, Guest identity khi `memberId=NULL`, Firebase password/Google migration, guest→existing transfer, dữ liệu thật và cutover phải thiết kế/duyệt riêng.
5. Linux AMD64 đã qua build + smoke HTTP/SSE trong emulation, **chưa chạy full 89-test suite trên Linux AMD64 vật lý**; chưa được coi là chứng minh tương thích/hạ tầng production.

Không thay đổi Flutter, Firebase, accounting semantics, golden expected, migrations 001–004; không commit/push/deploy. Dừng tại N-03 để review.
