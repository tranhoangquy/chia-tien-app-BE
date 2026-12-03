\set ON_ERROR_STOP on
DO $$
DECLARE groups_count integer; slots_count integer; membership_count integer;
BEGIN
  SELECT count(*) INTO groups_count FROM groups
    WHERE creator_uid = 'quota-race-guest';
  SELECT count(*) INTO slots_count FROM guest_group_slots
    WHERE account_uid = 'quota-race-guest';
  SELECT count(*) INTO membership_count FROM group_memberships
    WHERE account_uid = 'quota-race-guest';
  IF groups_count <> 3 OR slots_count <> 3 OR membership_count <> 3 THEN
    RAISE EXCEPTION 'quota race left inconsistent rows: groups %, slots %, memberships %',
      groups_count, slots_count, membership_count;
  END IF;
END $$;
