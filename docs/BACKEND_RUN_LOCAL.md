# Chạy Tripi BE local/test — stack chuẩn

Xác minh ngày 2026-11-18: `tripi-n03-test-db-1` (PostgreSQL 18.6) và `tripi-n03-test-api-1` (Node 24) chạy **healthy**. API chỉ publish `127.0.0.1:18088`, PostgreSQL chỉ publish `127.0.0.1:55439`. `/health/ready` trả `migrationVersion: 11`; role DB runtime `tripi_test_app` không phải superuser. Không có Firebase, shared database hoặc production deployment trong stack này.

## Bật và kiểm tra

Trong `chia-tien-app-BE/backend`, `.env.local` chỉ chứa mật khẩu **test** riêng cùng hai cổng; file được Git ignore và nên có quyền `600`. Máy này đã có file đó cho stack đang chạy. Nếu thiết lập máy khác, tạo file với các khóa `TRIPI_TEST_DB_PASSWORD`, `TRIPI_TEST_APP_PASSWORD`, `TRIPI_LOCAL_DB_PORT=55439`, `TRIPI_LOCAL_API_PORT=18088`; không dùng mật khẩu thật/production.

Google OIDC trực tiếp có file riêng `backend/.env.google.local` (Git-ignore;
mẫu `backend/.env.google.local.example`). Điền **Web/server OAuth client ID**
vào `TRIPI_GOOGLE_SERVER_CLIENT_ID`; không điền client secret. Compose chỉ nạp
file này vào service API. Giá trị rỗng giữ Google ở trạng thái fail-closed.
Sau khi điền ID, phải build lại image từ source mới rồi recreate API; chỉ
`up --no-build` không cập nhật runtime. FE phải dùng cùng Web/server ID làm
audience và iOS OAuth client ID riêng trong `config/google.local.json`.

```sh
cd /Users/quyth/Documents/Playground/chia-tien-app-BE/backend
docker compose --env-file .env.local -f compose.n03.test.yaml up -d --no-build
docker compose --env-file .env.local -f compose.n03.test.yaml ps
curl -fsS http://127.0.0.1:18088/health/ready
docker compose --env-file .env.local -f compose.n03.test.yaml logs -f api
```

Compose chạy migration checksum 001–011 bằng admin role trước khi API dùng runtime role. `migrate` là one-shot service `Exited (0)`; chỉ `db` và `api` cần chạy lâu dài. Flutter iOS Simulator dùng `http://127.0.0.1:18088`; Android Emulator dùng `http://10.0.2.2:18088` với debug/test gate hiện có. Không dùng HTTP endpoint này trong release.

`flutter run` debug mặc định nay gọi Node API local/test tại `127.0.0.1:18088` trên iOS Simulator (Android Emulator dùng `10.0.2.2:18088`). Trên iPhone 15 **Simulator**, sau khi API đã healthy, từ repo Flutter chạy `flutter run -d "iPhone 15"`. Cổng khác vẫn cần cấu hình tường minh:

```sh
flutter run -d "iPhone 15" -t lib/main.dart \
  --dart-define=TRIPI_NODE_BACKEND_TEST=true \
  --dart-define=TRIPI_NODE_BACKEND_URL=http://127.0.0.1:18088
```

Hot restart không thay được `dart-define` của build cũ. Địa chỉ `127.0.0.1` này chỉ dành cho simulator chạy trên cùng Mac; iPhone thật cần backend LAN/HTTPS được cấu hình riêng, không dùng lệnh trên.

```sh
# Tạm dừng, giữ dữ liệu giả:
docker compose --env-file .env.local -f compose.n03.test.yaml stop api db

# Chạy lại:
docker compose --env-file .env.local -f compose.n03.test.yaml up -d --no-build

# Xóa container/network của stack chuẩn nhưng giữ volume:
docker compose --env-file .env.local -f compose.n03.test.yaml down
```

**Không dùng `down -v`** nếu chưa quyết định xóa volume `tripi-n03-test_pgdata` (không khôi phục được). Không dùng `docker system prune` để dọn Tripi vì có thể ảnh hưởng dự án khác.

## Source đổi và regression

Image `tripi-node-api:local` hiện tại được đóng gói **offline** từ source BE và npm cache có sẵn. `up --no-build` không tự cập nhật image khi source đổi. Khi sửa backend, chạy TypeScript typecheck/build và tạo image mới. Dockerfile chuẩn có `npm ci`; build sạch cần cache Linux tương ứng hoặc quyền tải package chính thức—không tự mặc định quyền Internet trong N-07.

Full `npm test` cần Node 24, PostgreSQL 18 **test riêng sạch**, admin role cho migration/backup tests và runtime role không-superuser. Không dùng volume stack chuẩn cho full suite có mutation/rate limit; `npm run test:unit` không thay thế PostgreSQL integration. Xem [tiến độ N-07](BACKEND_N07_PROGRESS.md), [OpenAPI](../backend/openapi.yaml) và [checklist migration](N07_MIGRATION_OPERATOR_CHECKLIST.md).

`TRIPI_ENV=production` hiện fail closed; production HTTPS/hosting/credential contract chưa được duyệt. Stack này chỉ dành cho local/test.

## iPhone thật dùng chung database với simulator

Giữ nguyên cặp `tripi-n03-test-db-1` / `tripi-n03-test-api-1`. Proxy TLS
`tool/local_device_https_proxy.mjs` chỉ bind IP LAN của Mac và chuyển vào
API loopback `18088`; không tạo DB hoặc publish PostgreSQL ra LAN. Chạy
`tool/setup_local_device_tls.sh PRIVATE_LAN_IP` để tạo CA/certificate test
trong `.local-tls/` (Git-ignore). App debug dùng pin certificate thay vì
yêu cầu cài CA lên iPhone; Safari vẫn cảnh báo CA test. Lệnh proxy và
`flutter run` trên Turtle: [RUN_PHYSICAL_NODE_TEST.md](../../chia-tien-app/docs/RUN_PHYSICAL_NODE_TEST.md).
