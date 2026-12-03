\set ON_ERROR_STOP on
BEGIN;

CREATE FUNCTION tripi_test_reject(statement text, expected_state text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE actual_state text;
BEGIN
  BEGIN
    EXECUTE statement;
    SET CONSTRAINTS ALL IMMEDIATE;
    RAISE EXCEPTION 'statement unexpectedly succeeded: %', statement;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS actual_state = RETURNED_SQLSTATE;
    IF actual_state <> expected_state THEN RAISE; END IF;
  END;
  SET CONSTRAINTS ALL DEFERRED;
END $$;

INSERT INTO accounts(uid, kind) VALUES ('guest:/legacy+1', 'guest');
INSERT INTO accounts(uid, kind, email, email_key)
VALUES ('user:registered-a', 'registered', 'a@example.test', 'a@example.test'),
       ('user:registered-b', 'registered', 'b@example.test', 'b@example.test');

INSERT INTO groups(id, name, creator_uid)
VALUES ('group:g1', 'Group G1', 'guest:/legacy+1'),
       ('group:g2', 'Group G2', 'user:registered-a');
INSERT INTO member_identities(group_id, member_id, last_known_name)
VALUES ('group:g1', 'member:g', 'Guest'),
       ('group:g1', 'member:a', 'A'),
       ('group:g1', 'member:unlinked', 'Unlinked'),
       ('group:g2', 'member:a2', 'A in G2');
INSERT INTO active_members(group_id, member_id, name, normalized_name, account_uid)
VALUES ('group:g1', 'member:g', 'Guest', 'guest', 'guest:/legacy+1'),
       ('group:g1', 'member:a', 'A', 'a', 'user:registered-a'),
       ('group:g1', 'member:unlinked', 'Unlinked', 'unlinked', NULL),
       ('group:g2', 'member:a2', 'A in G2', 'a in g2', 'user:registered-a');
INSERT INTO group_memberships(account_uid, group_id, source, member_id)
VALUES ('guest:/legacy+1', 'group:g1', 'creator', 'member:g'),
       ('user:registered-a', 'group:g1', 'invite', 'member:a'),
       ('user:registered-b', 'group:g1', 'invite', NULL),
       ('user:registered-a', 'group:g2', 'creator', 'member:a2');
INSERT INTO guest_group_slots(account_uid, slot_no, group_id)
VALUES ('guest:/legacy+1', 0, 'group:g1');
SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;

-- PK, unique, check, FK and cross-group/membership guards.
SELECT tripi_test_reject(
  $$INSERT INTO accounts(uid,kind) VALUES ('guest:/legacy+1','guest')$$, '23505');
SELECT tripi_test_reject(
  $$INSERT INTO accounts(uid,kind,email,email_key) VALUES ('another','registered','A@example.test','a@example.test')$$, '23505');
SELECT tripi_test_reject(
  $$INSERT INTO guest_group_slots(account_uid,slot_no,group_id) VALUES ('guest:/legacy+1',3,'group:g2')$$, '23514');
SELECT tripi_test_reject(
  $$UPDATE group_memberships SET member_id='member:a2' WHERE account_uid='guest:/legacy+1' AND group_id='group:g1'$$, '23503');
SELECT tripi_test_reject(
  $$UPDATE group_memberships SET member_id='member:a' WHERE account_uid='guest:/legacy+1' AND group_id='group:g1'$$, '23514');
SELECT tripi_test_reject(
  $$INSERT INTO active_members(group_id,member_id,name,normalized_name,account_uid)
    VALUES ('group:g1','member:unlinked','Another Guest','another guest','guest:/legacy+1')$$, '23505');
SELECT tripi_test_reject(
  $$INSERT INTO group_memberships(account_uid,group_id,source) VALUES ('user:registered-b','group:g2','creator')$$, '23514');
SELECT tripi_test_reject(
  $$INSERT INTO groups(id,name,creator_uid) VALUES ('guest-no-slot','No Slot','guest:/legacy+1')$$, '23514');
SELECT tripi_test_reject(
  $$UPDATE guest_group_slots SET account_uid='user:registered-b' WHERE group_id='group:g1'$$, '23514');

INSERT INTO settlements(group_id,id,from_member_id,to_member_id,amount,status,paid_at)
VALUES ('group:g1','paid-1','member:a','member:g',50,'paid',now());
SELECT tripi_test_reject(
  $$UPDATE settlements SET amount=51 WHERE group_id='group:g1' AND id='paid-1'$$, '23514');
SELECT tripi_test_reject(
  $$DELETE FROM settlements WHERE group_id='group:g1' AND id='paid-1'$$, '23514');

-- Unlink removes active identity while access and historical PAID anchor survive.
UPDATE group_memberships SET member_id=NULL
 WHERE account_uid='user:registered-a' AND group_id='group:g1';
DELETE FROM active_members WHERE group_id='group:g1' AND member_id='member:a';
SET CONSTRAINTS ALL IMMEDIATE;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM group_memberships
                 WHERE account_uid='user:registered-a' AND group_id='group:g1'
                   AND member_id IS NULL) THEN
    RAISE EXCEPTION 'membership access was lost';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM settlements
                 WHERE group_id='group:g1' AND id='paid-1' AND status='paid') THEN
    RAISE EXCEPTION 'PAID history was lost';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM member_identities
                 WHERE group_id='group:g1' AND member_id='member:a') THEN
    RAISE EXCEPTION 'historical Member ID was lost';
  END IF;
END $$;

-- Whole-group deletion is allowed, including its PAID history.
DELETE FROM groups WHERE id='group:g1';
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM settlements WHERE group_id='group:g1') THEN
    RAISE EXCEPTION 'group deletion left settlement orphan';
  END IF;
END $$;
ROLLBACK;
