# N-03 local/test runbook — chưa phải production

## Khởi động và migration

- Dùng Node.js 24, PostgreSQL 18, database giả `tripi_test_*`, role migration-admin riêng và role runtime không-superuser. Không dùng Firebase.
- Sao lưu database trước migration trên môi trường có dữ liệu. `backend/tool/migrate.sh` xác minh tên DB, checksum và serialize runner; migration 005 chỉ bổ sung metadata JSONB và replay watermark cho bảng outbox của migration 001. Không chỉnh 001–004, không có lệnh `down` tự động.
- Local: cấp `TRIPI_ENV=test`, `TRIPI_PGHOST=127.0.0.1`, port/DB/user phù hợp rồi chạy `bash tool/migrate.sh` bằng admin; cấp runtime role bằng `tool/setup_test_runtime_role.sql`; chạy `npm ci && npm run build && npm test`. `/health/ready` yêu cầu đủ checksum 001–005 và runtime role không-superuser.
- Docker test: từ `backend/`, cấp **hai mật khẩu tạm qua environment** (`TRIPI_TEST_DB_PASSWORD`, `TRIPI_TEST_APP_PASSWORD`), chạy `docker compose -f compose.n03.test.yaml up --build -d api`, rồi xác nhận `docker compose ... ps` và `docker exec tripi-n03-test-api-1 node -e "fetch('http://127.0.0.1:8080/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"`. Migrate là tác vụ one-shot exit 0; không dùng `up --wait` cho toàn stack vì có thể coi container migrate đã hoàn tất là unhealthy. Migrate dùng namespace mạng của DB nhưng runner vẫn kết nối loopback; API dùng Docker DNS `db`. Mạng test là `internal`, không publish API hoặc DB ra host. Không commit `.env`, không dùng cấu hình này cho production. `docker compose ... down` dừng stack; không dùng `down -v` trừ khi xác nhận xóa đúng volume test.
- Readiness: `/health/live` chỉ xác nhận process; `/health/ready` xác nhận DB/migrations. `/health/metrics` trả số request theo lớp trạng thái, pool và SSE mà không có UID/token; **không publish endpoint này qua proxy public**.

## Outbox/SSE

- Mỗi business mutation ghi event trong cùng SQL transaction. `pg_advisory_xact_lock(827734034)` serialize thứ tự cấp event ID theo thứ tự commit giữa nhiều server. Rollback loại luôn event. Metadata chỉ lưu `requestId`, không có token, email, mật khẩu hay dữ liệu kế toán.
- SSE `/v1/events` dùng Bearer access token; một process poll outbox đã commit mỗi 1 giây. Mỗi lượt giữ `FOR SHARE` trên session và memberships trong lúc xếp frame để revoke không commit trước frame đó. Stream đóng khi session hết hạn/rotate/revoke hoặc mất một membership đã quan sát; Member bị unlink nhưng membership còn thì stream vẫn hợp lệ.
- `Last-Event-ID` là cursor toàn cục. Không có header: bắt đầu từ high-water hiện tại, không phát lịch sử. Reconnect: gửi ID cuối đã nhận, server replay tối đa 100 event/lượt. Cursor sai/future trả 422; cursor thấp hơn retention watermark trả 410. Client phải idempotent theo `eventId` và sau reconnect/khoảng trống luôn fetch Home/Group snapshot chuẩn từ API. SSE chỉ báo thay đổi, không phải source of truth kế toán.
- DB tạm mất kết nối: không gửi event khi chưa revalidate được quyền; thử poll lại, đóng stream sau 30 lượt lỗi liên tiếp. Client reconnect bằng ID cuối. Pool có idle-socket error handler để process không chết khi mạng DB rớt. Backpressure đóng stream chậm, giới hạn 256 stream/process. Shutdown đóng stream trước HTTP/pool.
- Group bị xóa làm membership biến mất; stream của thành viên cũ đóng và client phải refetch Home. Không phát nội dung của nhóm đã mất quyền để “bù” event deletion.

## Backup/restore, rollback

- Test drill tạo hai database giả riêng, `pg_dump -Fc` từ source trong lúc có write đồng thời, `pg_restore` vào database rỗng, đối chiếu 001–005, Members, Expense, PAID ID/amount/direction/name snapshot/paidAt và outbox. Truncated dump phải fail. Dump/DB test bị xóa sau drill.
- Production tương lai cần backup mã hóa, lưu off-host, kiểm tra checksum, bản sao bất biến, lịch restore định kỳ, WAL/PITR và người chịu trách nhiệm. Một lần `pg_dump` chỉ cho RPO tại thời điểm snapshot; chưa chốt RPO/RTO mục tiêu. Kết quả mili-giây của test nhỏ **không** dự báo restore dữ liệu thật.
- Rollback migration 005 trên test: dừng API, restore snapshot đã kiểm chứng vào DB mới rồi trỏ lại bản API tương thích; **không sửa/xóa migration đã áp dụng**. Sau cutover thật không được rollback Flutter/Firebase bằng đổi endpoint đơn thuần; cần write freeze và reconciliation được phê duyệt.
- PC1 active, PC2 backup/standby mới là đề xuất: PC1 có PostgreSQL + API; PC2 nhận backup/WAL theo kênh mã hóa, kiểm tra restore độc lập, chỉ promote sau fencing và xác định write authority. Chưa cấu hình replication/failover thật.

## Retention và giám sát cần quyết định

- N-03 **không xóa tự động** `outbox_events`. Đề xuất đo event/day, kích thước bảng/index, tuổi cursor thực tế; chỉ sau khi chốt replay window mới được advance `outbox_retention_state.min_replay_event_id` và xóa các hàng cũ theo transaction/batch. Client cursor quá cũ nhận 410 để refetch.
- `idempotency_records` là tombstone chống resurrect Group/Expense đã xóa; không purge theo TTL tùy tiện. Cần quyết định thời hạn retry tối đa, retention/archival và cơ chế chống tái sử dụng key sau archival trước khi xóa.
- Theo dõi 5xx, readiness, pool waiting, SSE active/failed polls, tốc độ outbox tăng, disk/WAL, backup age, restore drill và độ trễ reconnect. Request logs dạng structured; handler chỉ log class/status/requestId, không log secret hay raw lỗi DB. Chưa có hệ thống alerting/metrics production.
