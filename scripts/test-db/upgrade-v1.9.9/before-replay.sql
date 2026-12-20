-- Between the update and the replay (scripts/check-upgrade.sh): p1 chooses away, which the replay
-- keeps (assert.sql, phase 'replay').
UPDATE public.user_presence SET status = 2 WHERE profile_id = '10000000-0000-4000-8000-000000000001';
