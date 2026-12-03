# Tripi API /v1 — N-02 local/test contract

Machine-readable contract: [`../backend/openapi.yaml`](../backend/openapi.yaml). **N-02 đã chạy các route auth, profile, Home, Groups, Members, Expenses, Balances, Settlements và Invites trên local/test PostgreSQL; `/v1/events` vẫn planned N-03.** Kết quả thực tế ở [`BACKEND_N02_TEST_REPORT.md`](BACKEND_N02_TEST_REPORT.md). Checkpoint B Dart trước đây chỉ là hồ sơ lịch sử.

## Nguyên tắc transport

JSON qua HTTPS khi vận hành thực; local loopback HTTP cho development. Client giữ opaque access/refresh token an toàn, gửi `Authorization: Bearer <access>`. `POST /v1/auth/guest` là ngoại lệ anonymous bootstrap. Login existing nhận **guest session hiện tại**; server kiểm tra credential thật trước. Nếu guest có business data mà transfer chưa được triển khai thì trả `guest-transfer-unavailable`, **không** đổi guest session/UID/data; không chặn vào màn credential. Guest không có business data có thể login account hiện hữu. Register từ guest giữ cùng UID. Password reset email, Google OIDC và guest→existing trusted transfer chưa được implement trong Phase 2A; không có endpoint success giả.

Mọi response lỗi có `{code,message,requestId}`. `401` cho token/credential không hợp lệ, `403` cho thiếu group/creator permission, `404` cho object không tồn tại trong phạm vi được quyền, `409` cho conflict/revision/quota/identity, `410` cho invite hết hạn/revoke, `422` cho dữ liệu sai, `428` cho thiếu `If-Match`, `429` cho rate limit, `503` cho backend capability/DB unavailable. `Idempotency-Key` bắt buộc cho group/expense create; actor UID **không** nằm trong body. Tiền VND trên JSON là chuỗi thập phân, Node dùng `bigint`, PostgreSQL dùng `BIGINT`. Client gửi ordered participant `{memberId,included}`; server tính `finalOwedAmount`. `accountingRevision` cũng trả dạng chuỗi.

## Phạm vi endpoint đã thiết kế

| Module | Endpoint | Semantics trọng tâm |
|---|---|---|
| Auth | `POST /v1/auth/guest`, `/register`, `/login`, `/refresh`, `/logout`; `PUT /v1/auth/password` | Guest UID thật; register cùng UID; opaque session rotation/revocation; rate limit + Argon2id; password change cần current password |
| Account | `GET/PATCH /v1/me` | Profile `myName` riêng với Member.name |
| Home | `GET /v1/home` | Group list của account, tổng pending tất cả group; không hiểu là nợ riêng user |
| Groups | `GET/POST /v1/groups`, `GET/PATCH/DELETE /v1/groups/{groupId}`, `POST .../leave` | Create group+creator identity+slot trong một transaction; delete chỉ creator; leave chỉ non-creator |
| Members | `GET/POST .../members`, `PATCH/DELETE .../members/{memberId}`, `POST .../identity/claim`, `/identity/new` | Claim explicit; xóa linked Member giữ access và PAID, identity unresolved; payer/last Member blocked |
| Expenses | `GET/POST .../expenses`, `PATCH/DELETE .../expenses/{expenseId}` | Server tính split/balance/PENDING; PAID giữ nguyên; ordered participants |
| Balances/Settlements | `GET .../balances`, `GET .../settlements`, `POST .../settlements/{settlementId}/mark-paid` | Balance từ Expense; idempotent PAID, paidAt đầu tiên thắng |
| Invites | `POST/DELETE .../invites`, `GET /v1/invites/{token}`, `POST .../join` | 8-char/24h, preview hạn chế, join lại kiểm tra expiry/revoke, identity selection khi cần |
| Realtime | `GET /v1/events` SSE | Chỉ event metadata của group có access, recheck session/membership, reconnect bằng event ID rồi snapshot |
| Ops | `GET /health/live`, `/health/ready` | Liveness khác readiness; readiness đòi PG + migration version hợp lệ |

## Contract nhóm, identity, accounting

`POST /v1/groups` nhận group name/icon và `firstMemberName` riêng; success trả group/membership/creator Member trong snapshot. Guest quota 3 là authoritative, command thứ tư trả `guest_group_quota_exceeded` và không để orphan. `GET /v1/groups` chỉ nhóm trong membership. Idempotency ledger migration 004 lưu dấu khóa create; retry cùng key không nhân đôi, payload khác 409, retry sau xóa trả `idempotency_target_gone` thay vì tạo lại. Group delete làm mất PAID **chỉ vì cả group bị xóa theo yêu cầu creator**, khác hoàn toàn xóa một Member/Expense.

`POST /v1/invites/{token}/join` trả `identityStatus=selection_required` kèm **chỉ** unlinked Members khi cần chọn; nếu không có candidate và profile `myName` có giá trị, tạo Member linked mới. Nếu `myName` chưa có, membership có thể ở trạng thái unresolved và client cần đặt profile trước khi gọi `/identity/new`. Claim explicit; người khác claim trước trả `member_claimed_by_other_account`, không tạo duplicate. Same account rejoin idempotent. Member ID chứa ký tự đặc biệt trong URL phải percent-encode.

`POST/PATCH/DELETE expense` ghi Expense và refresh PENDING **trong một PostgreSQL transaction**. `If-Match` bắt buộc; thiếu trả `revision_required` (428), cũ trả `accounting_revision_conflict` (409), client fetch lại snapshot. `mark-paid` với PENDING chuyển sang PAID; request trùng trên PAID trả lại cùng row/paidAt, không tăng revision lần hai. PAID bất biến. Quyền group membership không phụ thuộc `membership.memberId`, nên trạng thái unresolved vẫn đọc và thao tác các route không yêu cầu identity riêng.

## Realtime/event semantics

SSE event dạng `id: <eventId>`, `event: group_revision`, `data: {"groupId":"...","revision":N,"kind":"accounting"}`. Event ID tăng đơn điệu; event không chứa số tiền/tên. Chỉ dispatch sau commit; rollback không có event. Nếu session revoke/leave/delete, stream đóng và reconnect bị từ chối. Client coi SSE là invalidation, gọi `GET /v1/groups/{id}` hoặc `/v1/home` lấy canonical snapshot. Nếu event bị mất/retention hết, trả trạng thái bắt buộc resync, không giả định delta đầy đủ.

## Future transfer contract — chưa kích hoạt

Khi được triển khai: `begin` tạo attempt/nonce cho Guest G, target A tự đăng nhập và `authorize` bằng session riêng trong hạn ngắn, `complete` dưới Guest session thực hiện preflight overlap và transaction chuyển membership/Member.userId/ownership/quota rồi mới cho client switch primary session. Một overlap ⇒ `same-group-accounting-conflict`, zero business mutation; no-overlap ⇒ giữ Group/Member/Expense/PAID IDs. Retry cùng attempt trả kết quả cũ. `transfer_attempts` và `account_transfers` đã có trong schema design; **OpenAPI active paths chưa khai báo chúng** để client không hiểu nhầm tính năng đã sẵn sàng. Cũng không khai báo password-reset/Google fake success trước khi chốt cơ chế thật.

N-01 Node dùng access token 15 phút, refresh token 30 ngày, Argon2id `m=19456 KiB,t=2,p=1`, rate limit auth và JSON body tối đa 16 KiB. N-02 thêm rate limit invite preview/join. Token chỉ lưu SHA-256 hash trong PostgreSQL; refresh rotation là một lần dùng. Pagination caps, outbox retention và SSE thuộc checkpoint sau.
