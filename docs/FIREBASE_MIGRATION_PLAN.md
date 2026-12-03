# Firebase → PostgreSQL — kế hoạch migration, Checkpoint A

Trạng thái: **chỉ thiết kế**, không kết nối Firebase, không dump dữ liệu thật, không chạy migration. Nguồn gốc/invariants chi tiết ở [`FIREBASE_REMOVAL_AUDIT.md`](FIREBASE_REMOVAL_AUDIT.md); schema đích ở [`BACKEND_DATA_MODEL.md`](BACKEND_DATA_MODEL.md). Flutter hiện vẫn chạy Firebase. Không dual-write Firebase/PostgreSQL thiếu reconciliation.

## Tách migration schema và migration dữ liệu

Versioned SQL migrations ở Checkpoint B tạo schema PostgreSQL từ môi trường rỗng; **không** đồng nghĩa đã import user data. Data migration chỉ sau khi có snapshot được phép, công cụ mapping, quyền vận hành, reconciliation và rollback drill. `migration_map` giữ source path/checksum/target key để retry idempotent; không re-ID. `Group.id`, `Member.id`, `Expense.id`, `Settlement.id`, UID cũ là các chuỗi cần giữ byte-for-byte ở mức Unicode, không convert UUID hoặc chuẩn hóa tên trong history.

## Inventory cần có trước khi chạm dữ liệu thật

1. Xác nhận DEV/PROD source of truth, số account anonymous/registered, Google/password provider, users có/không có profile, legacy `groupIds`, memberships null/missing memberId, creatorUid thiếu, slot lệch, linked Member trùng UID, invites expired/revoked, transfer jobs/attempts. Không đoán owner/identity từ tên.
2. Export nhất quán `users`, `memberships`, `guestGroupSlots`, `groups/members/expenses/settlements`, `invites`, `accountTransfers`, `accountTransferAttempts` và Firebase Auth identities/credential metadata qua quyền vận hành được phê duyệt. `ExportGroupUseCase` base64 JSON **không đủ**. Snapshot cần encryption, checksum, manifest counts và thời gian cắt.
3. Khảo sát chi tiết Firebase password hash/export parameter. Không lưu plaintext, không giả định password cũ có thể dùng Argon2id trực tiếp. Chọn verifier bridge tạm thời có kiểm soát hoặc reset mật khẩu với mail delivery đã duyệt. Firebase guest credential mất sau uninstall không thể tự phục hồi từ UID/tên/group. Google OIDC là quyết định riêng.
4. Định nghĩa trạng thái quarantine cho owner thiếu/identity bất hợp lệ; migration dry-run trả danh sách cần xử lý có bằng chứng, không tự grant access hay claim tên.

## Dry run, đối chiếu, cutover

- Dựng PostgreSQL local/test bằng versioned migrations, restore snapshot vào khu vực cách ly, chạy transformer idempotent. Chuyển Auth UID trước, rồi group/access/identity, expense + ordered participants, PAID/PENDING, invites/slots/transfer records. Đồng hồ Firestore `Timestamp` và ISO strings quy về UTC theo field type, không xáo thứ tự participants.
- Kiểm tra counts per collection/table, checksum mỗi group, tổng amount Expense/PAID, số/chiều PENDING recompute, Member FK cross-group, một linked active Member/UID/group, memberId membership, quota 0–3, creator access, invite expiry, group legacy lỗi. So sánh nhiều lần dry-run cùng input cho cùng kết quả.
- Tại cutover thật cần freeze writes hoặc CDC/watermark đã chứng minh; Auth + Firestore export không tự bảo đảm cùng snapshot. Import delta sau freeze, chạy reconciliation cuối, mở backend mới trên một canary, theo dõi errors và giữ old build/backup. Flutter Firebase hiện tại không đổi cho đến khi các gate này PASS và có lệnh cutover riêng.
- Legacy group thiếu creator, Member.userId bị sai, guest membership không có identity, và PAID tham chiếu Member đã bị xóa phải được phân loại. Dùng `member_identities` anchor cho lịch sử; không tạo active Member giả chỉ để thỏa FK. Đối với linked Member bị xóa ở mô hình mới, membership vẫn tồn tại nhưng `member_id=NULL` theo quyết định đã duyệt.

## Backup và rollback

Trước khi có production writes ở PostgreSQL: rollback client về Firebase cũ chỉ sau khi đối chiếu snapshot/writes và xác nhận Firebase chưa bị thay đổi. Sau khi PostgreSQL nhận writes: **không** rollback bằng đổi endpoint. Phải freeze writes, xác định khoảng event mới, reverse migration hoặc xử lý reconciliation từng command (Group create/delete, expense edit, PAID, invite, account upgrade/transfer), rồi mới quyết định khôi phục. WAL/PITR, `pg_dump`/restore và backup off-host cùng restore drill là gate vận hành. Trong Phase 2A chỉ cần kiểm thử backup/restore **local test DB** ở Checkpoint D, không có production cutover.

## Những quyết định còn mở

Firebase credential bridge/reset password; guest UID/session proof và guest mất credential; Google Sign-In; email delivery; offline cache/mutation; account deletion/privacy; DEV/PROD dataset và legacy repair; giới hạn tải exact settlement; server vật lý/TLS/backup/RPO/RTO. Không tự triển khai các tính năng này như đã được phê duyệt.
