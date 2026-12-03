# Tripi backend Node.js — trạng thái N-03 local/test

Node.js 24 LTS + TypeScript strict + Fastify + `pg` + Argon2id đã có auth/session và business routes trong `backend/src`. N-02 chạy 21 golden vectors qua `accounting.ts` và HTTP/PostgreSQL integration thật. N-03 bổ sung outbox giao dịch, SSE và kiểm thử backup/restore trên dữ liệu giả. **Production deployment và Flutter cutover chưa triển khai.** Không xem báo cáo Dart Checkpoint B là kết quả Node.

## Ranh giới module

```text
Fastify REST /v1
  -> xác thực opaque session (actor UID từ server)
  -> authorization: membership / creator / current Member identity
  -> application command hoặc query
  -> pure accounting TypeScript + PostgreSQL transaction
  -> PostgreSQL migrations 001–005 / committed outbox
  -> SSE group-scoped /v1/events (chỉ tín hiệu; REST snapshot là nguồn chuẩn)
```

N-01 có config fail closed, health, pool `pg`, Guest/password auth, opaque sessions và policies. N-02 có Groups, Members, Expenses, Balances, Settlements, Invites, Home, revision CAS, quota transaction và golden parity độc lập với Flutter. N-03 bổ sung outbox giao dịch, replay SSE, kiểm thử backup/restore và quan sát local; Linux API image và production hardening toàn diện vẫn cần nghiệm thu riêng.

## Bất biến khi port

- Mỗi request nhóm phải có session hợp lệ và quyền membership; quyền creator khác quyền Member kế toán. Không nhận UID client làm actor.
- Guest có tối đa ba owned groups; join invite không dùng slot. Group + creator Member + membership + quota slot phải cùng transaction. Xóa nhóm theo creator xử lý slot và history của cả nhóm.
- Account UID, Member ID và membership.member_id tách biệt. Claim phải explicit; không dựa vào tên. Xóa linked Member giữ membership/access, historical identity anchor và PAID; membership.member_id thành NULL.
- Expense dùng integer VND và participant order. Mỗi lần add/edit/delete hoặc xóa Member phải recompute balance, áp các PAID theo from/to, rồi sinh PENDING. PAID ID, amount, direction, paidAt và name snapshot bất biến. Pending có thể đảo chiều.
- Guest → existing cần credential của account đích và chứng minh hai principal; nếu overlap cùng group thì zero business mutation. Backend tương lai phải port protocol có kiểm thử trước khi mở tính năng.
- Ghi trong transaction có group row lock/revision; event rollback cùng giao dịch và SSE chỉ phát sau commit. Event mang group ID/revision/kind, không mang dữ liệu kế toán; stream kiểm tra lại session và membership.

Migrations 001–004 và runner được giữ nguyên; N-03 thêm migration 005 cho metadata/watermark outbox. N-02 thêm migration 004 chứa idempotency ledger để retry muộn không tạo lại group/expense đã xóa. OpenAPI mô tả API local/test gồm `/v1/events`. `docs/BACKEND_TEST_REPORT.md` là hồ sơ Dart lịch sử.

## Độ chính xác tiền

TypeScript `accounting.ts` dùng `bigint`, PostgreSQL lưu `BIGINT`, JSON API và golden vectors dùng chuỗi thập phân; input vượt `9223372036854775807` hoặc số thập phân/khoa học bị từ chối. Flutter hiện vẫn dùng `int`/Firebase; adapter decimal-string phải được review và kiểm thử trước cutover.
