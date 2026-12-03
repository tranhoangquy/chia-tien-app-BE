# Tripi backend — Node.js / local test

N-01 cung cấp auth/session; N-02 bổ sung Business API và lõi kế toán TypeScript kiểm chứng bằng 21 golden vectors Flutter. N-03 thêm transactional outbox, SSE và kiểm thử khôi phục/vận hành. Flutter hiện có entrypoint Node-only; chưa production cutover hoặc deploy. Stack chuẩn trên máy này là PostgreSQL 18 + Node API từ `backend/compose.n03.test.yaml`, chỉ publish trên loopback. Xem [hướng dẫn chạy](docs/BACKEND_LOCAL_SETUP.md) và [tiến độ N-07](docs/BACKEND_N07_PROGRESS.md).

- [Cấu trúc và trạng thái](docs/BACKEND_ARCHITECTURE.md)
- [Chạy backend local/test (stack hiện tại)](docs/BACKEND_RUN_LOCAL.md)
- [Runbook N-03: SSE, migration, backup và rollback](docs/BACKEND_N03_RUNBOOK.md)
- [Danh mục tài sản giữ/xóa và test matrix](docs/NODE_BACKEND_PORT_CHECKLIST.md)
- [PostgreSQL schema](docs/BACKEND_DATA_MODEL.md) và [OpenAPI local/test](backend/openapi.yaml)
- [Báo cáo Checkpoint B Dart trước đây](docs/BACKEND_TEST_REPORT.md) chỉ là hồ sơ lịch sử, không phải bằng chứng Node đã PASS.

Không có backend runtime kép. Source Firebase cũ chỉ còn trong tài liệu migration/lịch sử; không dùng cho runtime Node.
