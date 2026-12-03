# Tripi — audit loại bỏ Firebase (Phase 1)

Ghi chú cập nhật N-00: lựa chọn Dart server trong audit này là phương án lịch sử, đã được thay bằng Node.js + TypeScript + Fastify theo quyết định mới. Các phát hiện về Flutter/Firebase và rủi ro migration vẫn là tài liệu đối chiếu; trạng thái triển khai Node xem `BACKEND_ARCHITECTURE.md`.

**Phạm vi:** khảo sát source tại `a4f76ec297ad971e93209c4036a524aff270f367` và working tree hiện có; thiết kế đích **Flutter → API tự quản lý → PostgreSQL**. Đây là phương án để phê duyệt, chưa phải thiết kế đã triển khai. Audit chỉ đọc source, rules, tests và tài liệu; **không truy cập Firebase DEV/PROD, không xuất dữ liệu thật, không chạy migration, build hay test**. Working tree đã có nhiều thay đổi chưa commit trước audit; báo cáo này là file duy nhất được thêm trong Phase 1.

## 1. Kiến trúc thực tế và điểm bám nguồn

```mermaid
flowchart LR
  UI[Flutter screens / RootShell] --> UC[AppContainer + use cases]
  UC --> D[Domain: entities, validation, balance, settlement]
  UC --> R[Firestore repositories]
  R --> FS[(Firestore: users / groups / invites)]
  UI --> FS
  UI --> DL[app_links / QR / native scheme]
  UC --> A[Firebase Auth + Google Sign-In]
  UC --> F[4 callable Functions: guest transfer]
  F --> FS
  F --> FA[Firebase Admin Auth]
  A --> AC[Firebase App Check]
  F --> AC
```

`lib/main.dart` gọi `lib/main_firebase.dart:main`; bootstrap `Firebase.initializeApp`, `AppCheckBootstrap.activate`, `FirebaseAuth.instance`, `FirebaseFirestore.instance`, rồi `AppContainer.firebase`, `OnboardingGate`, `AuthGateScreen`. `AuthGateScreen._configureSession` bootstrap anonymous trước khi dựng `RootShell`; `AuthSessionCoordinator` giữ các bước auth có thứ tự. DI thủ công tại `lib/application/app_container.dart:AppContainer.firebase/_wire`; domain ở `lib/domain`, use cases ở `lib/application/use_cases`, adapters ở `lib/data/repositories` và `lib/data/services`. `lib/main_design_system.dart` chỉ là showcase. `AppContainer.demo`, `AppContainer.persistent`, `LocalJsonStore` và file/in-memory repositories vẫn có trong source, nhưng không được chọn bởi `main.dart`; `lib/data/persistence/local_json_store.dart:LocalJsonStore` không phải nguồn dữ liệu online. Các file `theme_mode.preference` và cờ onboarding ở `lib/core/storage/theme_mode_store.dart` / `onboarding_store.dart` chỉ là sở thích thiết bị; không cần chuyển vào PostgreSQL.

`RootShell._load` dùng `DemoUiLoadSession`/`DemoUiSnapshot` để ghép nhiều lần đọc repositories; `RootShell._subscribeRealtime` tự nghe trực tiếp document group cùng ba subcollection members/expenses/settlements, sau thay đổi gọi tải lại. `SettleScreen._subscribeRealtime` nghe settlements riêng. Các listener này dùng `AppContainer.firestore` trực tiếp, nên thay repository mà quên presentation sẽ bỏ mất cập nhật nhiều máy. `DemoUiSnapshot.loadHomeOverview` cộng **mọi PENDING trong tất cả nhóm user tham gia**, không chỉ nợ của user; `DemoUiSnapshot.fromContainer` tính tổng trong một nhóm. `users/{uid}.myName` từ `FirestoreUserSettingsRepository` là tên account cho Home/Profile; `Member.name` là tên riêng trong nhóm.

Luồng UI chính được trace: `RootShell` mở Home, danh sách/detail nhóm, leaderboard, tab Tôi; `HomeDashboardScreen`/`SettleGroupPickerScreen` điều hướng thanh toán; `GroupDetailScreen` thêm/sửa/xóa member, expense và mở `GroupShareSheet`; `AddExpenseScreen` gọi create/update expense use cases; `SettleScreen._markPaid` gọi use case PAID; `ProfileScreen`/`ProfileSettingsSections` mở auth, tên profile, theme, password/help. `DeepLinkHandler.start` nhận `splitvibe://join?token=...` lúc khởi động và khi app đang chạy rồi `RootShell._openInvite` mở `InviteFlowScreen` (preview → join → chọn danh tính nếu cần). Native scheme có trong `android/app/src/main/AndroidManifest.xml` và `ios/Runner/Info.plist`.

## 2. Kiểm kê Firebase và dịch vụ liên quan

| Thành phần | Nguồn sử dụng / vai trò | Thay thế hoặc xử lý ở đích |
|---|---|---|
| `firebase_core` | `pubspec.yaml`; `main_firebase.dart:main`, `firebase_options.dart`; app phụ khi transfer | Bootstrap API origin/config mới; xóa SDK, options, native Firebase config sau cutover |
| `firebase_auth` | `FirebaseAuthRepository` anonymous, email/password, link, reset/change password; `FirebaseGoogleAuthService`; `AuthSessionCoordinator`; secondary auth trong `FirebaseGuestAccountTransferService` | Auth service trên server, session guest và account, login/link/transfer riêng; mật khẩu đã có cần kế hoạch di chuyển |
| `cloud_firestore` | 6 repositories `FirestoreGroup/Member/Expense/Settlement/Invite/UserSettingsRepository`; raw listeners trong `RootShell` và `SettleScreen`; `AppContainer.firestore` | API commands/queries và PostgreSQL transactions; websocket/SSE + refresh |
| `cloud_functions` | `FirebaseGuestAccountTransferService` gọi begin, authorize, transfer, status tại `asia-southeast1` | API trusted transfer state machine và xác minh hai principal; không chuyển thao tác này xuống client |
| `firebase_app_check` | `AppCheckBootstrap.activate`; primary/secondary app; callable token limited-use | Gỡ phụ thuộc Firebase. Backend dùng TLS, auth, rate limits, audit; attestation thay thế cần quyết định riêng, không giả định tương đương App Check |
| Firebase Admin/Functions server | `functions/src/index.js`, `transfer_planner.js`; `firebase-admin`, `firebase-functions`, `@google-cloud/firestore` | Port logic transfer + security vào backend giao dịch SQL; bỏ callable/admin khi ngừng Firebase |
| Rules, indexes, emulator | `firestore.rules`, `firestore.indexes.json` (không có composite index), `firebase.json`, `.firebaserc`, `functions/test/emulator/*` | Chuyển mỗi điều kiện rules thành kiểm tra server/constraint + test quyền API; không dùng rules làm DB policy duy nhất |
| Native config | `android/app/google-services.json`, `ios/Runner/GoogleService-Info.plist`, `lib/firebase_options.dart`, Gradle/Pods/Xcode integration | Gỡ khi toàn bộ SDK đã hết; vẫn giữ native `splitvibe` invite URL scheme |
| Google Sign-In | `google_sign_in` + `FirebaseGoogleAuthService` hiện nhận Google credential qua Firebase Auth | Nếu giữ Google, backend phải xác thực OIDC token và account-link an toàn; Google là bên thứ ba riêng, không phải Firebase. Quyết định sản phẩm cần chốt |
| Ads | `google_mobile_ads`, `lib/ads/admob_service.dart`; khởi tạo từ `main_firebase.dart` | Không phải Firebase; giữ/bỏ tùy quyết định quảng cáo, tránh gỡ nhầm khi gỡ Firebase |

`AppCapabilities` nhận diện **chỉ** project `splitvibe-dev` để bật mặc định Google và trusted transfer; App Check debug phải bật tường minh, production provider là Play Integrity / App Attest với DeviceCheck fallback (`lib/core/config/app_capabilities.dart`, `lib/core/firebase/app_check_bootstrap.dart`). `.firebaserc` và `firebase.json` cũng trỏ DEV. Đây là cấu hình trong source, **không chứng minh** trạng thái/deployment của môi trường từ xa. `functions/src/index.js` dùng service account runtime tên cụ thể của DEV; không đem nó sang server mới. Firestore Rules kiểm tra theo `request.auth.uid`, membership, creator/quota slot, invite token, paid immutability và mặc định deny ở cuối; `groups` cấm list tùy ý. Backend mới phải tự thực thi các ranh giới này, không chỉ dịch collections thành bảng.

Trong `pubspec.yaml` còn `fake_cloud_firestore`, `firebase_auth_mocks` ở dev dependencies; test/integration harness dùng chúng và Firebase Emulator. Chúng chỉ xóa khi test tương ứng đã được chuyển. Không tìm thấy package/đường code production cho Firebase Storage, FCM/push, upload file hay camera scan trong app; QR là `qr_flutter` render lời mời, OS camera có thể mở deep link qua `app_links` (`GroupShareSheet`, `DeepLinkHandler`). `google_mobile_ads` là tích hợp riêng, không đồng nghĩa FCM.

## 3. Dữ liệu và business invariant phải giữ

| Thực thể hiện tại | Source of truth / quan hệ cần bảo toàn |
|---|---|
| `AppUser`/profile | Firebase Auth UID là account identity; `users/{uid}.myName` là tên account. Anonymous user có UID dù không có profile document. Email/provider nằm ở Auth, không nằm trong `users` |
| `Group` | `groups/{groupId}`: id, name, icon, createdAt ISO, createdByUid, accountingRevision, guestQuotaSlot tùy guest |
| Access/membership | `users/{uid}/memberships/{groupId}`: source `creator|invite`, inviteToken khi invite, `memberId` nullable; legacy `users/{uid}.groupIds` còn được đọc; không đồng nhất quyền xem với người trong phép tính |
| Quota | `users/{uid}/guestGroupSlots/{0,1,2}` dành riêng group **guest sở hữu**; join không chiếm slot; create và delete ghép group/membership/slot trong transaction (`FirestoreGroupRepository.saveForViewer/delete`, rules) |
| Member | `groups/{groupId}/members/{memberId}`: name riêng group, `userId` nullable. Claim chỉ liên kết UID và giữ `Member.id`, name cùng mọi tham chiếu kế toán (`FirestoreMemberRepository.linkToUser`) |
| Expense | id, title, note, amount nguyên VND, payer Member.id, timestamps, **ordered** participants gồm memberId/included/finalOwedAmount (`Expense`, `EntityCodecs`) |
| Settlement | id, hướng from/to Member.id, nguyên VND, `pending|paid`, createdAt/paidAt, snapshot tên nullable. PAID giữ ID/thời điểm/lịch sử; PENDING dẫn xuất lại (`SettlementRefreshService`) |
| Invite | top-level `invites/{token}` 8 ký tự random Crockford Base32, hạn 24h, snapshot preview; `splitvibe://join?token=...` (`InviteToken`, `CreateGroupInviteUseCase`) |
| Transfer | `accountTransferAttempts/{guestUid}` challenge/TTL/rate limit; `accountTransfers/{guestUid}` kết quả complete do Admin SDK quản lý (`functions/src/index.js`) |

`DefaultExpenseService` và `ExpenseValidator` chỉ hỗ trợ chia đều với payer nằm trong người tham gia. `Rounding.splitEqual` chia nguyên, **phần dư dồn người được chọn cuối** (100/3 = 33,33,34); phải giữ thứ tự participant khi import và khi trả API. `DefaultBalanceService.calculateBalances`: mỗi Member `net = sum(expense paid by member) - sum(participant.finalOwedAmount)`. `SettlementRefreshService.refresh`: tính balance từ Expense; với từng PAID `net[from] += amount`, `net[to] -= amount`; giữ nguyên PAID rồi gọi `DefaultSettlementService.generateSuggestions` dùng tìm kiếm sparse-flow có memo để tối thiểu số giao dịch, tạo PENDING mới. Trường hợp expense sửa/xóa sau khi đã trả có thể tạo PENDING **đảo hướng** như hoàn tiền; không có refund entity. PAID tham chiếu member đã xóa vẫn được giữ, có name snapshot và tombstone net trong phép tính. `FirestoreSettlementRepository.replaceAllIfRevision` dùng `accountingRevision` CAS; `save` giữ lần PAID đầu tiên khi hai thiết bị bấm trùng.

`Create/Update/DeleteExpenseUseCase` hiện ghi expense trước rồi `SettlementRefreshService.refresh` sau; CAS bảo vệ refresh cạnh tranh, nhưng **hai bước không phải một transaction duy nhất**. `RemoveMemberUseCase` cấm xóa payer hoặc member cuối, loại participant còn lại và chia lại theo thứ tự rồi refresh; hiện cũng nhiều bước. Server mới nên gói từng **command** trong một SQL transaction, giữ nguyên kết quả toán và lỗi domain. `DeleteGroupUseCase` xóa invites/settlements/expenses/members/group theo nhiều bước; chỉ creator, kể cả còn pending. `LeaveGroupUseCase` chỉ thu hồi access của non-creator, không xóa Member/history. `JoinViaInviteUseCase` cấp membership rồi tìm UID-linked Member: 1 thì reuse/repair, >1 báo lỗi, 0 và còn unlinked thì picker **bắt buộc chọn rõ ràng**, 0 ứng viên thì tạo deterministic member; tuyệt đối không claim theo tên. `FirebaseGuestAccountTransferService` + `functions/src/index.js:executeTransfer/buildTransferPlan` giữ ID accounting, chặn mọi group overlap trước ghi, chuyển ownership/member link/membership và giải phóng guest slot nếu owned; source tối đa 100 group trong transaction này. Guest→new account liên kết credential giữ UID; guest→existing cần xác thực account đích riêng và chỉ switch primary session sau transfer.

`ExportGroupUseCase.execute` chỉ base64 JSON v1 gồm group/members/expenses/settlements; `ImportGroupShareUseCase.execute` upsert tuần tự. **Không phải backup/migration toàn hệ thống**: thiếu users/Auth, membership, quota, invite, revision, transfer, tính nhất quán snapshot; production UI dùng invite token chứ không dùng JSON import. `EntityCodecs` có thể tái sử dụng để đối chiếu field, nhưng **không** thay thế export có quyền, có kiểm tra và snapshot đồng bộ.

## 4. Kiến trúc đích đề xuất

```mermaid
flowchart LR
  App[Flutter UI + repositories API] -->|HTTPS REST commands/queries| API[Modular backend API]
  App <-->|WebSocket/SSE revision events| API
  API --> AUTH[Auth/session + authorization]
  API --> BIZ[Tripi accounting domain + transactions]
  API --> OUT[Event outbox]
  AUTH --> PG[(PostgreSQL)]
  BIZ --> PG
  OUT --> PG
  OPS[Backup/restore + reverse proxy TLS] --> PG
```

Đề xuất **một backend modular monolith tự host** (Dart server là ứng viên để tái dùng domain Dart và golden tests; lựa chọn framework/version chốt Phase 2 sau thử nghiệm toolchain), PostgreSQL cho cả local và server vật lý, reverse proxy TLS, migration SQL có version, connection pool, healthcheck, backup mã hóa và kiểm tra restore. Local dùng PostgreSQL và API cùng máy; app simulator/điện thoại cần URL tới máy local qua LAN hoặc tunnel tự quản lý, không hardcode `localhost` trên điện thoại. Không yêu cầu tài khoản cloud trả phí. SQLite trên điện thoại có thể làm **cache có phạm vi quyền**, nếu sau này được chấp thuận, nhưng PostgreSQL server là nguồn dữ liệu duy nhất. Không đưa DB credentials, admin key, invite hash hay thuật toán ủy quyền vào app.

Chuyển presentation qua `ApiAuthRepository`, `ApiGroup/Member/Expense/Settlement/Invite/UserSettingsRepository` hoặc query service tương đương; `AppContainer.api` thay `AppContainer.firebase`. Đưa raw Firestore listeners ra khỏi `RootShell`/`SettleScreen`, thay một `GroupChanges` abstraction nhận event `{groupId, revision, kind}`; khi reconnect hoặc thiếu sequence thì gọi lại snapshot canonical. Server chỉ phát event **sau commit**; mỗi subscription kiểm tra session và membership, thu hồi ngay khi leave/delete/logout. Home nhiều nhóm lấy một `GET /v1/home` có revision hoặc snapshot cùng thời điểm để tránh N+1/stale. UI vẫn dùng các model/route hiện tại. Server tái dùng hoặc port chính xác `ExpenseValidator`, `Rounding`, `DefaultBalanceService`, `DefaultSettlementService`, `SettlementRefreshService` theo golden vectors; tuyệt đối không tin `finalOwedAmount`/settlement do client tự gửi. Với số lượng member lớn, exact settlement search có thể tốn CPU; benchmark trước và chốt chính sách giới hạn riêng, không lặng lẽ đổi thuật toán.

## 5. Schema PostgreSQL dự kiến (logical, chưa chạy DDL)

Mọi amount là `BIGINT` VND với `CHECK > 0` nơi phù hợp; thời điểm dùng `timestamptz` UTC và giữ round-trip ISO; ID hiện tại giữ nguyên dạng text để không rewrite history. Dùng `UNIQUE`/`FOREIGN KEY` ghép `(group_id, member_id)` để tránh trỏ Member nhóm khác. Các constraint còn phụ thuộc quyết định member deletion; bảng dưới là **thiết kế đề xuất**, không khẳng định đã có.

| Bảng | Khóa / cột trọng tâm | Ràng buộc và lưu ý |
|---|---|---|
| `accounts` | `uid` PK, `kind` guest/registered, `email` nullable, `email_verified`, `profile_name` nullable, timestamps | Giữ UID cũ; email unique dạng chuẩn hóa khi khác null; guest chưa có profile vẫn có account row. Provider Google là quyết định riêng |
| `account_credentials` | account UID, loại password/Google, password hash hoặc provider subject, reset metadata | Argon2id cho mật khẩu **mới**; hash Firebase cũ không tự nhiên dùng được, xem §7. Refresh/session token lưu dạng hash trong `sessions` |
| `groups` | `id` PK, name, icon, creator_uid FK, created_at, `accounting_revision BIGINT` | Creator immutable trừ trusted transfer; row lock khi accounting/write/quota |
| `group_memberships` | `(account_uid, group_id)` PK, source, invite_token nullable, `member_id` nullable | Quyền truy cập; `member_id` phải trỏ person cùng group và user link tương ứng khi resolved; `ON DELETE` cần xử lý leave/delete rõ |
| `guest_group_slots` | `(guest_uid, slot_no)` PK, slot_no 0..2, group_id unique | Chỉ guest owner; `group_id` khớp creator; transaction create/delete/transfer. Registered sở hữu không giữ slot |
| `member_identities` + `active_members` | `(group_id, member_id)` ổn định; active name/user UID | Active name unique theo normalize trong group; `user_uid` unique theo group nếu có. Internal identity anchor/tombstone giữ PAID history sau khi active member bị xóa, nhưng **không** hiện như Member mới ở UI |
| `expenses` | `(group_id,id)` PK, title/note/amount/payer, created_at/updated_at | Payer tham chiếu active identity; cấm xóa payer; expense edit giữ id/createdAt |
| `expense_participants` | `(group_id,expense_id,position)` PK; member_id, included, final_owed_amount | `position` bảo toàn rounding; unique `(group_id,expense_id,member_id)`; transaction kiểm tra payer included và sum = amount |
| `settlements` | `(group_id,id)` PK, from/to identity, amount, status, created_at, paid_at, name snapshots | PAID bất biến về id/hướng/amount/createdAt/paidAt; PENDING có thể xóa/sinh lại; history không cascade khi active Member bị xóa |
| `invites` | token PK, group_id, created_at, expires_at, preview snapshot, revoked_at tùy chọn | 8 ký tự/24h; lookup theo token, chặn list công khai; một invite còn hiệu lực cho group theo current regeneration behavior |
| `transfer_attempts`, `account_transfers` | source UID PK, attempt ID, nonce hash, target UID, status/expiry/rate window/result | Chỉ backend thao tác; idempotency và audit Guest→existing; ghi cùng transaction business khi complete |
| `outbox_events`, `sessions`, `migration_map` | event seq/group/revision; session hash/account/expiry; source path→target key/checksum | Hạ tầng đồng bộ, thu hồi session và migration idempotency; không phát PII trong event |

`member_identities` là **đề xuất kỹ thuật** để SQL FK bảo vệ tham chiếu PAID khi active Member bị hard-delete theo hành vi hiện tại; ứng dụng vẫn chỉ thấy danh sách active. Cần chốt chính sách khi xóa Member đã link mà account vẫn còn membership: source hiện cho xóa Member, chưa tự xóa access và `membership.memberId` có thể trỏ ID đã xóa; flow join/claim có repair. Không thêm cascade tự động trước khi chủ dự án quyết định. `users/{uid}.groupIds` legacy phải chuyển thành membership có đánh dấu nguồn legacy/repair, không dùng làm grant tự tạo từ client. `accountTransfers`/attempts có thể lưu retention riêng; không xuất nonce thô. Có thể dùng migration bảng riêng để ghi nguồn object và checksum, bỏ sau thời gian rollback được duyệt.

## 6. API contract dự kiến và phân quyền

API nhận actor từ session/token server đã kiểm tra, **không** tin `uid`, role, balance hoặc Member.userId trong JSON client. Mọi endpoint group đọc/ghi cần membership; riêng delete group cần creator. Tạo mới/claim/link identity chỉ trong transaction với unique constraint. Error code giữ các trường hợp UI đang nhận (`invite_expired`, `member_already_claimed`, `duplicate_linked_members`, `guest_group_quota_reached`, `same-group-accounting-conflict`, `revision_conflict`...), kèm HTTP status phù hợp. Version `/v1`; mutating commands dùng idempotency key và `If-Match: accountingRevision` khi cần. Contract cụ thể để test trước implementation:

| Endpoint dự kiến | Kết quả/điều kiện |
|---|---|
| `POST /v1/auth/guest`, `GET /v1/me`, `POST /v1/auth/login`, `POST /v1/auth/logout` | Guest session có stable UID, login existing, logout sinh guest mới; session refresh/thu hồi rõ |
| `POST /v1/auth/register`, `POST /v1/auth/password/reset`, `POST /v1/auth/password/change`, `POST /v1/auth/google` nếu được duyệt | Register mới **upgrade cùng UID**; reset/change cần delivery đã chốt; Google OIDC server verify |
| `POST /v1/auth/transfer-attempts`, `POST /v1/auth/transfer-attempts/{id}/authorize`, `POST /v1/auth/transfer-attempts/{id}/complete`, `GET /v1/auth/transfers/{sourceUid}` | Cặp guest/target sessions khác nhau; challenge ngắn hạn, no-overlap, một transaction relink/ownership/quota, rồi client mới switch; cùng group trả conflict zero mutation |
| `GET/PATCH /v1/me/profile` | Chỉ profile name account; không đổi group Member.name |
| `GET /v1/home`, `GET /v1/groups`, `GET /v1/groups/{id}/snapshot` | Home aggregate nhiều nhóm; snapshot gồm group/members/expenses/settlements + revision và current membership; phân trang khi cần, không list group toàn hệ thống |
| `POST /v1/groups`, `PATCH /v1/groups/{id}`, `DELETE /v1/groups/{id}`, `POST /v1/groups/{id}/leave` | Create creator Member+membership+quota slot atomically; delete chỉ owner và cascade; creator không leave |
| `POST/PATCH/DELETE /v1/groups/{id}/members/{memberId}`, `POST /v1/groups/{id}/identity/claim`, `POST /v1/groups/{id}/identity/new` | Group name riêng, no auto-claim, preserve Member.id; remove kiểm tra payer/last member và refresh accounting |
| `POST/PATCH/DELETE /v1/groups/{id}/expenses/{expenseId}` | Server validate, split, persist expense và regenerate PENDING atomically, giữ PAID |
| `POST /v1/groups/{id}/settlements/{sid}/mark-paid` | Idempotent, lần PAID đầu tiên thắng, paidAt do server xác nhận; không cho client CRUD settlement thủ công |
| `POST /v1/groups/{id}/invites`, `DELETE /v1/groups/{id}/invites`, `GET /v1/invites/{token}`, `POST /v1/invites/{token}/join` | Revoke/regenerate 24h, preview chỉ thông tin an toàn, join kiểm tra lại expiry và có thể trả `identity_selection_required` |
| `GET /v1/events?since=...` hoặc WebSocket `/v1/events` | Chỉ group còn quyền, event thứ tự revision/sequence; reconnect truy vấn snapshot lại nếu mất gap |

Tạo group: transaction lock account/quota, kiểm tra 3 slot, insert group+creator membership+Member+slot, commit rồi emit event. Expense/member/accounting: lock group row (`SELECT ... FOR UPDATE`), đọc snapshot nhất quán, chạy cùng domain algorithm, ghi row + PENDING, tăng revision + outbox trong **một** transaction. PAID: lock group/settlement, nếu đã paid trả bản cũ, nếu pending xác nhận và tăng revision; không đặt `paidAt` từ request làm nguồn thời gian tin cậy. Invite: server CSPRNG token, unique và revoke/create cùng transaction, join access + identity selection theo case hiện tại. Transfer: khóa nguồn/đích theo thứ tự ổn định, kiểm tra overlap cả membership/legacy và linked identity, đổi đúng UID references cần thiết, xóa slot guest sở hữu, ghi job complete; retry cùng attempt chỉ trả kết quả cũ. Những thay đổi atomicity này là tăng an toàn dữ liệu, **không đổi kết quả kế toán**; cần parity tests để chứng minh.

## 7. Auth, dữ liệu hiện có và xuất/chuyển

1. **Inventory trước migration:** lấy snapshot Firestore đầy đủ bằng tài khoản vận hành hợp lệ khi Phase 2 được duyệt (users kể cả legacy groupIds, memberships, slots, groups/subcollections, invites, transfer attempts/results), đồng thời Firebase Auth export gồm anonymous UID, email, provider metadata và password hash config nếu đủ quyền. Đếm document theo collection, kiểm tra orphan/duplicate/missing linked Member/revision, group legacy thiếu `createdByUid`, checksum per group và ràng buộc quota. Group không có owner không thể tự suy ra creator từ tên hoặc Member đầu tiên; cần quy tắc repair được duyệt trước khi áp FK `creator_uid`. Chưa có lệnh export vận hành toàn phần trong `tool/`; `ExportGroupUseCase` không đủ. Không ghi thẳng dữ liệu DEV/PROD trong Phase 1.
2. **UID và credential:** giữ chuỗi Firebase UID làm `accounts.uid` để preserve group links, Member.userId, creator/transfer IDs. Google account dùng provider subject đã xác minh, không dựa email đơn thuần. Firebase password hash là định dạng riêng; cần khảo sát quyền export hash+parameters rồi proof-of-concept verifier **chỉ trong giai đoạn chuyển tiếp** hoặc chọn reset password có email delivery. Không giả định có thể giải mã password. Với guest, Firebase anonymous refresh credential không thể tự nhiên dùng để ký request API mới: cần bridge xác minh Firebase ID token cũ trong cửa sổ migration, hoặc flow liên kết account trước khi cutover. Bridge cần được phê duyệt, bảo vệ replay/expiry, chỉ chạy tạm thời và gỡ hết Firebase sau khi kết thúc. Guest đã mất thiết bị/token mà chưa link có thể không chứng minh UID; không hứa phục hồi tự động.
3. **Trình tự an toàn:** backup Firestore/Auth → restore thử vào môi trường cách ly → export snapshot nhất quán/có write freeze hoặc CDC được chứng minh → transform idempotent theo source path → import SQL trong transaction/batch có checkpoint → đối chiếu counts/checksums/PAID totals/settlement directions/quota/permissions → pilot nhóm test → canary client → cutover read/write. Nếu không có snapshot chung giữa Auth và Firestore, cần write freeze ngắn + export có watermark rồi đối chiếu delta; không tuyên bố nhất quán khi chưa có cơ chế. Quản lý dữ liệu nhạy cảm bằng encryption, access log hạn chế, TTL và xóa export tạm theo policy.
4. **Rollback:** trước cutover giữ bản Firebase cũ/backup và build cũ; đặt gate chuyển ghi để tránh **dual write không có reconciliation**. Nếu backend mới có write production rồi, quay về Firebase không thể chỉ đổi URL: cần reverse migration được kiểm thử hoặc freeze writes + restore đến checkpoint và xử lý các thao tác phát sinh; đây là gate bắt buộc trước public cutover. `pg_dump`/base backup + WAL/PITR, restore drill trên host khác, kiểm tra PAID/identity sau restore. Kịch bản revoke invite, group delete, transfer đang dở và guest mới phải nằm trong diễn tập.

## 8. Realtime, offline và edge cases

- **Nhiều thiết bị:** outbox + WebSocket/SSE gửi `(groupId, revision, eventId)`; quyền trên mỗi kết nối và khi rejoin, mất gói hoặc reconnect thì fetch snapshot. Không gửi nội dung tài chính qua event nếu không cần. Hai client sửa đồng thời dùng row lock/revision và lỗi retry có giới hạn; mark PAID lặp phải idempotent. Không xem event arrival là commit proof nếu API trả lỗi.
- **Mất mạng:** hiện Firestore SDK có cache/offline behavior do SDK cung cấp nhưng app dùng nhiều `.get()`/listeners; source không có offline-first queue nghiệp vụ riêng. Đích tối thiểu nên hiển thị snapshot cache chỉ đọc + trạng thái stale, chặn/queue có chủ đích các mutation; queued write cần idempotency, conflict UX và quyền membership còn hiệu lực. Không dùng local JSON/SQLite làm nguồn dữ liệu chính. Không hứa mức offline parity trước khi có acceptance.
- **Guest chưa có account:** API tự tạo guest principal/secret lưu an toàn trên máy; guest có đủ CRUD/share/join theo rule hiện tại, quota sở hữu tối đa 3. Mất thiết bị/clear storage mất guest secret nếu chưa upgrade; chính sách recovery cần quyết định.
- **Tham gia từ nhiều máy:** invite token cho preview, authenticated guest/registered mới join; group access và accounting identity tách nhau. Claim có race A/B phải dùng transaction + unique constraint; loser không tự tạo duplicate. Same UID rejoin dùng cùng Member.id; xóa linked Member cần policy riêng.
- **PAID lịch sử:** không regenerate, không cascade khi remove Member; giữ snapshots/tombstone ID; kiểm tra đảo hướng sau sửa/xóa expense. Không biến UI “Đánh dấu đã thanh toán” thành chuyển tiền thật.
- **Firebase Auth cũ:** migration cần đường chuyển UID/credential theo §7; Google, email/password và anonymous có mức bảo đảm khác nhau. Guest→existing no-overlap phải chuyển cùng lịch sử/ownership/slot; overlap chặn zero mutation.
- **Upload/push:** chưa tìm thấy Firebase Storage/FCM hoặc UI upload/scanner trong source hiện tại. Không tạo các dịch vụ này trong Phase 2 trừ khi có scope mới. `app_links` custom scheme và QR local vẫn dùng được; hostname Universal/App Links mới là quyết định riêng nếu đổi invite link.
- **Vận hành server vật lý:** single host là điểm lỗi; cần UPS, storage đủ, disk encryption, monitoring, TLS renewal, firewall chỉ mở API, không mở PostgreSQL ra Internet, backup off-host và restore drill. Các mục này không tạo cloud trả phí bắt buộc nhưng phải có người vận hành.

## 9. Kế hoạch Phase 2 theo các gói kiểm thử độc lập

| Gói | Bàn giao cụ thể | Gate nghiệm thu |
|---|---|---|
| 0. Quyết định & mẫu dữ liệu | Phê duyệt câu hỏi §10; thiết kế DDL/OpenAPI và migration mapping; seed dataset vô danh | Review schema/contract và matrix kế toán, chưa chuyển dữ liệu thật |
| 1. Domain parity | Tách domain Dart có thể chạy server hoặc port có golden fixtures cho rounding, tối ưu settlement, PAID/reverse/member removal | Toàn bộ tests domain hiện có + cùng vectors ở backend, không sai 1 VND/hướng |
| 2. PostgreSQL/API nền | Compose local, migrations, auth/session, RBAC, audit logs, backup/restore; không nối Flutter production | SQL constraints + integration permission/transaction/concurrency tests |
| 3. Group/identity/invite | CRUD group, quota 3, creator ownership, join/picker/claim/leave/delete, 8-char/24h | Guest 1→3 pass, 4 deny, invite join quota unchanged; race claim; không orphan |
| 4. Expense/accounting | Expense commands, revision, PAID/history, delete member, exact settlement algorithm | Golden regression + two-client race + crash injection chứng minh atomic command |
| 5. Flutter adapter/realtime | API repositories, auth flow, reconnect snapshots, bảo toàn UI; loại raw Firestore listeners | Widget flow parity + hai thiết bị local/physical qua backend local, offline/error UX |
| 6. Export/import staging | Full Firestore/Auth export, transform/checksum, guest/credential bridge POC, import idempotent | Dry-run nhiều lần ra cùng counts; audit orphan, PAID totals, quyền và quota; restore drill |
| 7. Cutover canary/rollback | Release config API endpoint, observability, backup checkpoint, rollback runbook; gỡ Firebase chỉ khi bridge kết thúc | Canary + outage/restart/reinstall/transfer/Google/password cases; xác nhận không còn SDK/call/config Firebase trong build đích |

Tests hiện có là nền so sánh, không phải bảo đảm migration: `test/application/settlement_payment_history_test.dart`, `settlement_regression_test.dart`, `member_and_group_management_test.dart`, `member_identity_claim_test.dart`, `auth_session_coordinator_test.dart`; `test/data/firestore_settlement_concurrency_test.dart`, `guest_group_quota_test.dart`, `group_invite_test.dart`; `functions/test/emulator/transfer_emulator.test.js`, `guest_quota_rules.test.js`; `integration_test/dev_*`. Fake Firestore/Auth không thực thi đầy đủ rules hoặc network; backend mới cần integration PostgreSQL/API thật và two-client tests. Sau khi adapter API đủ, chuyển từng test từ Firebase-specific sang contract tests rồi mới loại dependencies; giữ một bộ export/mapping tests cho dữ liệu cũ.

## 10. Quyết định cần chủ dự án phê duyệt trước Phase 2

1. **Dữ liệu cần giữ:** DEV có được migrate hay chỉ production? Có Firebase PROD/dữ liệu thật chưa? Xử lý group legacy không có `createdByUid` ra sao? Mốc cutover, mức downtime/write freeze chấp nhận, thời gian giữ backup và giới hạn rollback.
2. **Mật khẩu cũ:** được dùng verifier hash Firebase trong bridge tạm thời nếu export đủ tham số, hay buộc reset mật khẩu? SMTP/self-hosted mail nào sẽ gửi reset/verification? Không tự tạo tài khoản dịch vụ ngoài.
3. **Guest bị mất credential:** buộc upgrade trước cutover, cung cấp hỗ trợ thủ công có xác minh, hay chấp nhận không khôi phục được? Không thể khẳng định UID chỉ bằng tên/group.
4. **Google Sign-In:** giữ Google OIDC (vẫn là bên thứ ba, dù không Firebase) hay bỏ? Nếu giữ, chốt liên kết UID hiện hữu và tình huống email trùng/password account.
5. **Member đã link bị xóa:** account còn membership có được tiếp tục xem/sửa group? Giữ pointer tombstone hay ép chọn identity lại? Không âm thầm xóa membership của người khác.
6. **Offline UX:** chỉ đọc cache hay cho phép queue mutation khi mất mạng; mức stale acceptable; có cho confirm PAID offline không?
7. **Invite URL:** giữ `splitvibe://join` và 8 ký tự/24h hay có nhu cầu Universal/App Links. Phase 1 mặc định giữ hiện trạng.
8. **Account deletion/privacy:** hiện repo chưa có flow xóa account; chốt cách xử lý owner/shared groups, PAID history, invites, email và retention trước public release. Không suy diễn cascade.
9. **Chi phí/vận hành:** host vật lý, backup off-host, TLS/domain, email delivery, monitoring, chịu trách nhiệm khôi phục sự cố và mục tiêu RPO/RTO. Không thể hứa vận hành ổn định chỉ bằng PostgreSQL local.
10. **Khả năng tải:** trần số member/group/expense để kiểm tra exact sparse settlement và transaction size; không thay thuật toán nếu chưa được duyệt.

## 11. Ghi chú về bằng chứng và mâu thuẫn tài liệu

- `docs/business_requirements.md` còn đoạn nói Spark/trusted transfer đang blocked; working tree hiện tại `lib/core/config/app_capabilities.dart:AppCapabilities` bật transfer mặc định cho `splitvibe-dev`, và `functions/src/index.js` có bốn callable. Đây là **drift tài liệu**; audit không xác thực deployed state từ xa.
- `docs/ANONYMOUS_FIRST_AUTH.md` mở đầu vẫn nói “production Firebase-only” và có đoạn Spark chưa deploy dù phần sau nói DEV capability mặc định bật; dùng code/rules hiện tại làm bằng chứng cho migration, không dùng đoạn trạng thái cũ làm xác nhận deployment.
- `docs/firestore-final-data-model.md` mô tả `Member.id` do `IdFactory.next('member')`; creator và account-linked join thực tế dùng deterministic `member-account-${Uri.encodeComponent(uid)}` ở `CreateGroupUseCase`, `JoinViaInviteUseCase`, `ChooseMemberIdentityUseCase`. Import phải giữ **cả hai** loại ID nguyên văn.
- Comment `ExportGroupUseCase`/`ImportGroupShareUseCase` còn mô tả mô hình chia sẻ offline “không có server”, trong khi `RootShell._importGroup` production chỉ nhận invite token và Firebase là backend. Đừng xây migration dựa vào comment legacy đó.
- Không có bằng chứng đã chạy `flutter analyze`, `flutter test`, Functions/Emulator hay đối chiếu dữ liệu thật trong Phase 1; không ghi PASS cho các bước ấy. Kiến trúc/DDL/API ở §4–§9 là **đề xuất** cần phê duyệt và chứng minh bằng tests Phase 2.

**Kết luận Phase 1:** Có thể thiết kế Tripi chạy trên backend tự quản lý và PostgreSQL mà giữ nguyên model kế toán, nhưng chưa thể thực hiện cutover an toàn trước khi chốt đường chuyển Firebase Auth (đặc biệt guest/password), dữ liệu cần migrate, member deletion và rollback sau khi đã có write mới. Dừng tại báo cáo này để chờ phê duyệt; không chuyển sang Phase 2.
