\set ON_ERROR_STOP on
BEGIN;
INSERT INTO groups(id, name, creator_uid)
VALUES (:'group_id', 'Race', 'quota-race-guest');
INSERT INTO group_memberships(account_uid, group_id, source)
VALUES ('quota-race-guest', :'group_id', 'creator');
INSERT INTO guest_group_slots(account_uid, slot_no, group_id)
VALUES ('quota-race-guest', 2, :'group_id');
COMMIT;
