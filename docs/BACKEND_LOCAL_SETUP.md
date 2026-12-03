# Tripi backend local/test — N-03

> Hồ sơ hướng dẫn N-03 lịch sử. Stack Docker local/test chuẩn hiện tại và lệnh chạy BE được ghi tại [BACKEND_RUN_LOCAL.md](BACKEND_RUN_LOCAL.md). Các câu mô tả Flutter/Firebase bên dưới không còn phản ánh runtime hiện tại.

Backend yêu cầu Node.js `24.22.1` (pin tại `backend/.node-version`) và PostgreSQL 18. Chỉ dùng database giả `tripi_test_*` hoặc local `tripi_dev_*` trên loopback. `TRIPI_ENV=production` bị từ chối. Ngoại lệ duy nhất cho bind `0.0.0.0` và DB host `db` là `TRIPI_ENV=test` cùng `TRIPI_DOCKER_TEST=true` trong Compose test, với API chỉ publish ở `127.0.0.1`. Không kết nối Firebase, không cutover Flutter.

```sh
cd backend
node --version
npm ci
npm run typecheck
```

Khởi tạo PostgreSQL 18 test bằng `compose.test.yaml` hoặc một cluster local riêng. Chạy nguyên `tool/migrate.sh` trên database test rỗng bằng migration-admin. Runner từ chối môi trường/database không khớp, serialize bằng advisory lock và kiểm tra checksum. Sau migration, cấp cho role runtime **không-superuser** quyền CONNECT, USAGE schema, SELECT/INSERT/UPDATE/DELETE bảng và USAGE/SELECT sequences; không chạy HTTP server bằng migration-admin.

Các biến cho runtime/test:

```sh
export TRIPI_ENV=test
export TRIPI_PGHOST=127.0.0.1
export TRIPI_PGPORT=<local-test-port>
export TRIPI_PGDATABASE=tripi_test_<name>
export TRIPI_PGUSER=<non-superuser-runtime-role>
export TRIPI_PGPASSWORD=<ephemeral-test-password>
export TRIPI_MIGRATION_ADMIN_USER=<local-test-migration-admin>
npm test
```

`TRIPI_MIGRATION_PASSWORD` có thể cấp riêng qua môi trường nếu admin cần password; không lưu credential vào repo hoặc command history. Full `npm test` **bắt buộc có PostgreSQL thật**: HTTP integration chạy bằng runtime role trên database trên; migration integration tạo một database `tripi_test_n01_migration_*` riêng, chạy fixtures/concurrency rồi xóa đúng database test đó. Nếu chưa có PostgreSQL, `npm run test:unit` chỉ chạy fixture/config và không đủ để xác nhận N-01.

Sau khi test, `npm run build && npm start` chạy API trên `127.0.0.1:8080` (hoặc `TRIPI_PORT`), `/health/live` độc lập DB và `/health/ready` chỉ 200 khi role không-superuser, DB kết nối được và checksum migrations 001–005 đúng. `/health/metrics` chỉ dành cho loopback/test; không expose qua proxy public. Ctrl+C/SIGTERM đóng SSE, HTTP và pool.

N-03 có `/v1/events` SSE thông báo thay đổi đã commit; client vẫn đọc dữ liệu chuẩn qua API. Các amount VND trên JSON dùng chuỗi thập phân, `If-Match` revision bắt buộc khi thêm/sửa/xóa Expense. Xem `backend/openapi.yaml` và `docs/BACKEND_N03_RUNBOOK.md`; Flutter adapter và Firebase credential migration chưa được triển khai.
