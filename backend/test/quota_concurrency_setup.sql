\set ON_ERROR_STOP on
BEGIN;
INSERT INTO accounts(uid, kind) VALUES ('quota-race-guest', 'guest');
INSERT INTO groups(id, name, creator_uid)
VALUES ('quota-owned-1', 'One', 'quota-race-guest'),
       ('quota-owned-2', 'Two', 'quota-race-guest');
INSERT INTO group_memberships(account_uid, group_id, source)
VALUES ('quota-race-guest', 'quota-owned-1', 'creator'),
       ('quota-race-guest', 'quota-owned-2', 'creator');
INSERT INTO guest_group_slots(account_uid, slot_no, group_id)
VALUES ('quota-race-guest', 0, 'quota-owned-1'),
       ('quota-race-guest', 1, 'quota-owned-2');
COMMIT;
