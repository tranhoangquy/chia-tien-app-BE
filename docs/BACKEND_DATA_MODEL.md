# Tripi PostgreSQL — Checkpoint B schema

Trạng thái: **migrations 001–004 đã chạy và qua PostgreSQL integration tests local**, nhưng chưa import dữ liệu thật hoặc được xem là production-ready. SQL nằm ở `backend/migrations/`, runner ở `backend/tool/migrate.sh`; version 004 thêm idempotency ledger, không sửa 001–003. Nguồn đối chiếu từ Flutter repo: `firestore.rules`, `lib/core/persistence/entity_codecs.dart`, `lib/domain/entities/*`, `functions/src/transfer_planner.js` và [`FIREBASE_REMOVAL_AUDIT.md`](FIREBASE_REMOVAL_AUDIT.md). PostgreSQL là nguồn dữ liệu chính của kiến trúc đích; Flutter hiện chưa cutover. Mỗi ID hiện có lưu `text` nguyên văn; không ép UUID, không encode lại UID/Member ID legacy.

## Quy tắc vật lý chung

- PK/FK cho dữ liệu nhóm dùng `(group_id, id)`; tiền `bigint` nguyên VND, không dùng `numeric`/float cho phép chia. Thời gian `timestamptz` UTC, ISO round-trip ở API. Group revision `bigint NOT NULL DEFAULT 0`.
- IDs và names kiểm tra non-empty; không tự giới hạn format UID legacy trừ kích thước tối đa vận hành cần khảo sát ở data inventory. Các ID mới có thể giữ `IdFactory`/deterministic `member-account-...` hiện tại.
- Mỗi transaction accounting khóa group row. FK bảo vệ cross-group. Business invariants như tổng `final_owed_amount == expense.amount` và payer included được server tính/kiểm tra trong cùng transaction; `CHECK` đơn giản không tính tổng nhiều row.
- Tên Member normalize giống `AddMember/UpdateMemberUseCase` (trim, gộp whitespace, lowercase); lưu `normalized_name` do server tính và unique `(group_id, normalized_name)`. Cần golden tests Unicode giữa Dart và PostgreSQL; không suy luận rằng SQL `lower()` mặc nhiên bằng Dart.
- Không dùng cascade từ `active_members` sang `settlements`. Group deletion riêng do creator là hành động xóa **toàn group**; có thể dùng cascade nội bộ sau authorization/transaction, nhưng PAID không được cascade khi xóa một Member.

## Bảng và ràng buộc

| Bảng | Cột chính / khóa | FK / unique / hành vi |
|---|---|---|
| `accounts` | `uid text PK`, `kind guest|registered`, `email text NULL`, `email_key text NULL`, `profile_name text NULL`, `created_at`, `updated_at` | `email_key` là normalized email server tính, unique khi non-null. Guest chưa có `users/{uid}` vẫn có row. `profile_name` tách Member.name. UID Firebase cũ có thể import nguyên vẹn |
| `account_credentials` | `(account_uid, provider)` PK; `password_hash text NULL`, `provider_subject text NULL`, `created_at` | FK account. Phase 2A chỉ password Argon2id; Google subject/reserved provider chưa kích hoạt. Không lưu plaintext/refresh Firebase token |
| `sessions` | `id` internal PK, `account_uid`, `access_hash`, `refresh_hash`, `issued_at`, `expires_at`, `refresh_expires_at`, `revoked_at`, `rotation` | FK account, hash unique. Opaque random tokens; rotate refresh atomically, revoke và SSE check. Session mất thì guest không tự recover |
| `groups` | `id text PK`, `name`, `icon`, `creator_uid`, `created_at`, `accounting_revision` | FK creator account; mới tạo bắt buộc creator. Legacy thiếu `createdByUid` đưa vào quarantine migration, không tự đoán. Không lưu balance cố định |
| `group_memberships` | `(account_uid, group_id)` PK; `source creator|invite|legacy`, `invite_token NULL`, `member_id NULL`, `joined_at` | FK account/group; `(group_id, member_id)` trỏ `active_members` khi non-null. `member_id=NULL` là access có nhưng identity chưa resolved. Creator không được leave; invited/legacy không bị xóa khi active Member bị xóa |
| `guest_group_slots` | `(account_uid, slot_no)` PK; `slot_no smallint CHECK 0..2`, `group_id UNIQUE` | FK account/group; transaction create/delete/transfer bảo đảm group.creator_uid khớp. **Không** ép account.kind luôn guest: guest→new account giữ UID và các slot cũ có thể còn theo dữ liệu hiện hành; đăng ký mới bỏ giới hạn create nhưng delete vẫn giải phóng slot cũ |
| `member_identities` | `(group_id, member_id)` PK; `last_known_name NULL`, `created_at` | Anchor ID kế toán ổn định; giữ khi Member active bị xóa để PAID/pending đảo chiều còn tham chiếu. `last_known_name` chỉ là fallback, name snapshot trong settlement vẫn ưu tiên |
| `active_members` | `(group_id, member_id)` PK; `name`, `normalized_name`, `account_uid NULL` | FK anchor/optional account; unique `(group_id, normalized_name)` và unique `(group_id, account_uid)` khi account_uid non-null. Member list chỉ query bảng này. Claim null→caller UID atomically; không tự claim theo name |
| `expenses` | `(group_id, id)` PK; `title`, `note NULL`, `amount bigint >0`, `paid_by_member_id`, `created_at`, `updated_at` | FK payer tới **active_members cùng group**; khóa xóa payer khi Expense còn tham chiếu. ID/created_at giữ khi edit |
| `expense_participants` | `(group_id, expense_id, position)` PK; `member_id`, `included bool`, `final_owed_amount bigint >=0` | FK expense và active Member cùng group; unique `(group_id, expense_id, member_id)`. `position` giữ thứ tự chia phần dư. `included=false` thì amount=0. Server kiểm tra payer included, >=1 included, sum=expense.amount |
| `settlements` | `(group_id,id)` PK; from/to member ID, amount>0, status `pending|paid`, created_at, paid_at, from/to name snapshot NULL | FK cả hai hướng tới **member_identities** cùng group, không tới active_members. `from<>to`; paid_at đúng status. PAID bất biến ở application + DB trigger/privileged write boundary; PENDING có thể thay toàn bộ theo revision |
| `invites` | `token text` PK với CHECK 8 ký tự, group_id, created_at, expires_at, revoked_at NULL, group_name/icon/member_count/total_spent snapshot | Token alphabet hiện hành; expiry = created+24h; index group_id; unique một invite chưa revoke cho group bằng partial unique. Expired được revoke khi tạo invite mới. Preview không chứa expense/member names |
| `idempotency_records` | `(account_uid,scope,key)` PK, request_hash, resource_id, created_at | Migration 004; dấu khóa create còn lại sau khi group/expense bị xóa, ngăn retry muộn tạo lại tài nguyên; chỉ mất khi account được xóa |
| `transfer_attempts` | `source_uid` PK, attempt_id unique, nonce_hash, target_uid NULL, status, expires_at, rate window/count | Chỉ trusted service ghi; target phải có fresh authenticated session, nonce hash không trả lại sau authorize |
| `account_transfers` | `source_uid` PK, target_uid, status, completed_at, group_count, result checksum/version | Idempotent complete. Phase 2A chỉ schema/contract; **không có success giả** hoặc transfer endpoint hoạt động khi chưa xác minh cả hai principal |
| `outbox_events` | `event_id bigint generated`, `group_id text`, `revision bigint`, `kind`, `created_at` | Không FK bắt buộc tới group vì delete event cần sống qua group delete. Payload chỉ metadata, index `(group_id,event_id)`. N-02 chưa ghi/dispatch event; triển khai N-03 |
| `migration_map` | `(source_system, source_path)` PK, `target_table`, `target_key`, `source_checksum`, `imported_at`, `status` | Chỉ migration tool có quyền; cho dry-run/idempotency/đối chiếu, không phục vụ user API |

Ràng buộc chéo `membership.member_id ↔ active_members.account_uid`, `group.creator_uid ↔ creator membership`, `guest_group_slots.group_id ↔ group.creator_uid` vượt quá một FK đơn. Migration 002 dùng deferred constraint triggers và đã qua PostgreSQL integration tests, kể cả race guest slot; không dựa vào client tự tuân thủ. Nhóm legacy có owner thiếu hoặc link sai cần repair/quarantine trong migration dữ liệu sau này, không tự chọn creator hay Member theo tên.

## Quyết định Member deletion đã được chủ dự án chốt

Trong một transaction: khóa group, cấm xóa payer hoặc Member cuối; loại participant và chia lại phần dư theo thứ tự; `group_memberships.member_id=NULL` của account có link tới Member đó; xóa `active_members`, giữ `member_identities`; giữ membership/access và PAID rows/name snapshots; regenerate PENDING theo PAID direction; tăng revision. N-02 **chưa ghi outbox** (N-03). Không auto-claim theo profile name. Xóa group bởi creator mới được xóa toàn bộ anchor/history của **group đó**.

## Index đã có trong migrations

- `group_memberships(account_uid, group_id)` PK và `(group_id, account_uid)` cho quyền/subscriber.
- `active_members(group_id, account_uid)` partial unique; `(group_id, normalized_name)` unique.
- `expenses(group_id, created_at DESC, id)`, `expense_participants(group_id, expense_id, position)`.
- `settlements(group_id, status, created_at, id)`, `invites(group_id)` và token PK.
- `outbox_events(group_id,event_id)`, `sessions(access_hash)`, `sessions(refresh_hash)`, `sessions(account_uid,revoked_at)`.

Migration `001` định nghĩa bảng/index/check/FK; `002` bổ sung deferred cross-document guards và PAID immutability guard; `003` thêm `auth_rate_limits`; `004` thêm `idempotency_records`. Cả bốn đã chạy trên PostgreSQL test và được rerun/concurrency/checksum kiểm chứng; 001–003 giữ nguyên checksum. Runner không reset; chỉ chấp nhận local/test database có tiền tố phù hợp. Dữ liệu test là giả; chưa import legacy hay benchmark production.
