-- Deferred checks observe the final state of a multi-document transaction.
-- They complement, but do not replace, application authorization/row locks.
CREATE FUNCTION tripi_assert_group_ownership() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target_group_id text;
  owner_uid text;
  owner_kind text;
  slot_count integer;
BEGIN
  IF TG_TABLE_NAME = 'groups' THEN
    target_group_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
  ELSE
    target_group_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.group_id ELSE NEW.group_id END;
  END IF;
  SELECT g.creator_uid, a.kind INTO owner_uid, owner_kind
    FROM groups g JOIN accounts a ON a.uid = g.creator_uid
    WHERE g.id = target_group_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM group_memberships m
    WHERE m.group_id = target_group_id AND m.account_uid = owner_uid
      AND m.source = 'creator'
  ) THEN
    RAISE EXCEPTION 'creator membership missing for group %', target_group_id
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1 FROM group_memberships m
    WHERE m.group_id = target_group_id AND m.source = 'creator'
      AND m.account_uid <> owner_uid
  ) THEN
    RAISE EXCEPTION 'non-owner creator membership for group %', target_group_id
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1 FROM guest_group_slots s
    WHERE s.group_id = target_group_id AND s.account_uid <> owner_uid
  ) THEN
    RAISE EXCEPTION 'guest slot owner mismatch for group %', target_group_id
      USING ERRCODE = '23514';
  END IF;

  SELECT count(*) INTO slot_count FROM guest_group_slots
    WHERE group_id = target_group_id;
  IF owner_kind = 'guest' AND slot_count <> 1 THEN
    RAISE EXCEPTION 'guest-owned group requires one quota slot: %', target_group_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER groups_owner_guard
  AFTER INSERT OR UPDATE OF creator_uid ON groups
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION tripi_assert_group_ownership();
CREATE CONSTRAINT TRIGGER memberships_owner_guard
  AFTER INSERT OR UPDATE OR DELETE ON group_memberships
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION tripi_assert_group_ownership();
CREATE CONSTRAINT TRIGGER guest_slots_owner_guard
  AFTER INSERT OR UPDATE OR DELETE ON guest_group_slots
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION tripi_assert_group_ownership();

CREATE FUNCTION tripi_assert_membership_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target_group_id text;
  target_member_id text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    target_group_id := OLD.group_id;
    target_member_id := OLD.member_id;
  ELSE
    target_group_id := NEW.group_id;
    target_member_id := NEW.member_id;
  END IF;
  IF target_member_id IS NULL THEN RETURN NULL; END IF;
  IF EXISTS (
    SELECT 1 FROM group_memberships m
    LEFT JOIN active_members a
      ON a.group_id = m.group_id AND a.member_id = m.member_id
    WHERE m.group_id = target_group_id AND m.member_id = target_member_id
      AND (a.member_id IS NULL OR a.account_uid IS DISTINCT FROM m.account_uid)
  ) THEN
    RAISE EXCEPTION 'membership/member account link mismatch in group %', target_group_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER memberships_identity_guard
  AFTER INSERT OR UPDATE OR DELETE ON group_memberships
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION tripi_assert_membership_identity();
CREATE CONSTRAINT TRIGGER active_members_identity_guard
  AFTER INSERT OR UPDATE OR DELETE ON active_members
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION tripi_assert_membership_identity();

-- A historical PAID row is immutable while its group exists. Cascading whole
-- group deletion remains possible because the group no longer exists then.
CREATE FUNCTION tripi_protect_paid_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'paid' AND EXISTS (SELECT 1 FROM groups WHERE id = OLD.group_id) THEN
    RAISE EXCEPTION 'PAID settlement is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER settlements_paid_immutable
  BEFORE UPDATE OR DELETE ON settlements
  FOR EACH ROW EXECUTE FUNCTION tripi_protect_paid_settlement();
