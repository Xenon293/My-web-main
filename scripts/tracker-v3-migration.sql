-- Tracker v3. Run AFTER tracker-v2-migration.sql. Review before running in Supabase SQL Editor.
-- Adds: difficulty tiers, HP death + potion, gold earning, habit RPC, Pomodoro focus sessions.
-- All tunable numbers are marked "TUNE". The optional lockdown is the LAST section (commented out).
-- If v3 was already installed before focus cancellation was added, run
-- scripts/tracker-v3-pomodoro-cancel.sql instead of rerunning this full migration.

-- ============================================================ 1. Columns
ALTER TABLE public.dailies
  ADD COLUMN IF NOT EXISTS difficulty text NOT NULL DEFAULT 'medium' CHECK (difficulty IN ('easy','medium','hard')),
  ADD COLUMN IF NOT EXISTS subject text,
  ADD COLUMN IF NOT EXISTS focus_target_min integer CHECK (focus_target_min > 0);  -- minutes of focus that auto-complete the daily

ALTER TABLE public.assignments
  ADD COLUMN IF NOT EXISTS difficulty text NOT NULL DEFAULT 'medium' CHECK (difficulty IN ('easy','medium','hard'));

ALTER TABLE public.rewards
  ADD COLUMN IF NOT EXISTS requires_health boolean NOT NULL DEFAULT false;  -- locked when HP < 30%

CREATE INDEX IF NOT EXISTS tracker_events_user_date_idx ON public.tracker_events (user_id, date);

-- ============================================================ 2. Helpers
CREATE OR REPLACE FUNCTION public.tracker_today() RETURNS date
LANGUAGE sql STABLE AS $$ SELECT (now() AT TIME ZONE 'Asia/Manila')::date $$;

-- TUNE: medium keeps your existing XP numbers unchanged
CREATE OR REPLACE FUNCTION public.tracker_xp_mult(d text) RETURNS numeric
LANGUAGE sql IMMUTABLE AS $$ SELECT CASE d WHEN 'easy' THEN 0.5 WHEN 'hard' THEN 1.5 ELSE 1 END $$;

-- TUNE: gold per completed daily (assignments pay double)
CREATE OR REPLACE FUNCTION public.tracker_gold_for(d text) RETURNS integer
LANGUAGE sql IMMUTABLE AS $$ SELECT CASE d WHEN 'easy' THEN 1 WHEN 'hard' THEN 4 ELSE 2 END $$;

-- One place for the level-up loop (replaces the copy-pasted blocks)
CREATE OR REPLACE FUNCTION public.award_xp_gold(p_user uuid, p_xp integer, p_gold integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE s public.user_stats%ROWTYPE; x integer; lvl integer; nxt integer;
BEGIN
  SELECT * INTO s FROM public.user_stats WHERE id = p_user FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  x := s.xp + p_xp; lvl := s.level; nxt := s.xp_to_next;
  WHILE x >= nxt LOOP x := x - nxt; lvl := lvl + 1; nxt := lvl * 100; END LOOP;
  UPDATE public.user_stats
     SET level = lvl, xp = x, xp_to_next = nxt, gold = gold + p_gold, updated_at = now()
   WHERE id = p_user;
END $$;

-- HP change with "death": at 0 HP -> full HP, lose some gold and the XP progress on the current level.
CREATE OR REPLACE FUNCTION public.apply_hp_delta(p_user uuid, p_delta integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE s public.user_stats%ROWTYPE; h integer;
BEGIN
  SELECT * INTO s FROM public.user_stats WHERE id = p_user FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  h := LEAST(s.hp_max, s.hp + p_delta);
  IF h <= 0 THEN
    UPDATE public.user_stats                       -- TUNE: death penalty
       SET hp = hp_max, gold = GREATEST(0, gold - 5), xp = 0, updated_at = now()
     WHERE id = p_user;
    INSERT INTO public.tracker_events(user_id, date, type) VALUES (p_user, public.tracker_today(), 'death');
    RETURN true;
  END IF;
  UPDATE public.user_stats SET hp = h, updated_at = now() WHERE id = p_user;
  RETURN false;
END $$;

-- ============================================================ 3. Completion RPCs (now SECURITY DEFINER, gold + difficulty)
CREATE OR REPLACE FUNCTION public.complete_tracker_daily(daily_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE d public.dailies%ROWTYPE; uid uuid := auth.uid(); today date := public.tracker_today(); xp integer; g integer;
BEGIN
  IF uid IS NULL THEN RETURN jsonb_build_object('ok', false); END IF;
  SELECT * INTO d FROM public.dailies WHERE id = daily_id AND user_id = uid FOR UPDATE;
  IF NOT FOUND
     OR d.last_completed_date IS NOT DISTINCT FROM today
     OR NOT (EXTRACT(DOW FROM today)::integer = ANY(d.days_of_week))
  THEN RETURN jsonb_build_object('ok', false); END IF;

  xp := round(d.xp_reward * public.tracker_xp_mult(d.difficulty))::integer;
  g  := public.tracker_gold_for(d.difficulty);
  UPDATE public.dailies SET completed = true, last_completed_date = today, schema_version = 2 WHERE id = d.id;
  PERFORM public.award_xp_gold(uid, xp, g);
  INSERT INTO public.activity_log(user_id,date,count) VALUES (uid,today,1)
    ON CONFLICT (user_id,date) DO UPDATE SET count = public.activity_log.count + 1;
  INSERT INTO public.tracker_events(user_id,date,type,xp_delta) VALUES (uid,today,'task_completed',xp);
  RETURN jsonb_build_object('ok', true, 'xp_gain', xp, 'gold_gain', g);
END $$;

CREATE OR REPLACE FUNCTION public.complete_tracker_assignment(assignment_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE a public.assignments%ROWTYPE; uid uuid := auth.uid(); today date := public.tracker_today(); base integer; gained integer; g integer;
BEGIN
  IF uid IS NULL THEN RETURN jsonb_build_object('ok', false); END IF;
  SELECT * INTO a FROM public.assignments WHERE id = assignment_id AND user_id = uid FOR UPDATE;
  IF NOT FOUND OR a.completed THEN RETURN jsonb_build_object('ok', false); END IF;

  base := round(a.xp_reward * public.tracker_xp_mult(a.difficulty))::integer;
  gained := CASE
    WHEN a.due_date IS NOT NULL AND today > a.due_date THEN GREATEST(1, floor(base / 2.0)::integer)  -- late: half XP
    ELSE base + CASE WHEN a.due_date IS NOT NULL AND today < a.due_date THEN a.bonus_xp ELSE 0 END    -- early: bonus
  END;
  g := CASE WHEN a.due_date IS NOT NULL AND today > a.due_date THEN 0 ELSE public.tracker_gold_for(a.difficulty) * 2 END;

  UPDATE public.assignments SET completed = true, completed_at = now() WHERE id = a.id;
  PERFORM public.award_xp_gold(uid, gained, g);
  INSERT INTO public.activity_log(user_id,date,count) VALUES (uid,today,1)
    ON CONFLICT (user_id,date) DO UPDATE SET count = public.activity_log.count + 1;
  INSERT INTO public.tracker_events(user_id,date,type,xp_delta) VALUES (uid,today,'task_completed',gained);
  RETURN jsonb_build_object('ok', true, 'xp_gain', gained, 'gold_gain', g);
END $$;

-- ============================================================ 4. HP penalties routed through apply_hp_delta
CREATE OR REPLACE FUNCTION public.apply_overdue_assignm ent_penalties(owner_id uuid)
RETURNS TABLE(assignment_id uuid, hp_lost integer) LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE today date := public.tracker_today(); a record;
BEGIN
  IF auth.uid() IS NOT NULL AND owner_id <> auth.uid() THEN RAISE EXCEPTION 'Not allowed'; END IF;
  FOR a IN UPDATE public.assignments x SET penalty_applied = true, hp_charged = true
    WHERE x.user_id = owner_id AND NOT x.completed AND NOT x.penalty_applied AND NOT x.hp_charged AND x.due_date < today
    RETURNING x.id, x.hp_penalty
  LOOP
    PERFORM public.apply_hp_delta(owner_id, -a.hp_penalty);
    INSERT INTO public.tracker_events(user_id,date,type,hp_delta) VALUES (owner_id,today,'task_missed',-a.hp_penalty);
    assignment_id := a.id; hp_lost := a.hp_penalty; RETURN NEXT;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.tracker_penalise_missed_dailies() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE m record; y date := public.tracker_today() - 1;
BEGIN
  FOR m IN
    SELECT d.user_id, d.hp_penalty FROM public.dailies d
    WHERE EXTRACT(DOW FROM y)::integer = ANY(d.days_of_week)
      AND d.last_completed_date IS DISTINCT FROM y
      AND (d.created_at AT TIME ZONE 'Asia/Manila')::date <= y     -- don't punish dailies created yesterday evening
  LOOP
    PERFORM public.apply_hp_delta(m.user_id, -m.hp_penalty);
    INSERT INTO public.tracker_events(user_id,date,type,hp_delta) VALUES (m.user_id,y,'task_missed',-m.hp_penalty);
  END LOOP;
END $$;

SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname = 'tracker-penalise-missed-dailies';
SELECT cron.schedule('tracker-penalise-missed-dailies', '1 16 * * *', $$ SELECT public.tracker_penalise_missed_dailies() $$);

-- ============================================================ 5. Rewards, potion, habits
CREATE OR REPLACE FUNCTION public.redeem_tracker_reward(reward_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r public.rewards%ROWTYPE; s public.user_stats%ROWTYPE; uid uuid := auth.uid();
BEGIN
  SELECT * INTO r FROM public.rewards WHERE id = reward_id AND user_id = uid FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'unavailable'); END IF;
  SELECT * INTO s FROM public.user_stats WHERE id = uid FOR UPDATE;
  IF NOT FOUND OR s.gold < r.cost THEN RETURN jsonb_build_object('ok', false, 'reason', 'insufficient_gold'); END IF;
  IF r.requires_health AND s.hp < s.hp_max * 0.3 THEN RETURN jsonb_build_object('ok', false, 'reason', 'low_hp'); END IF;
  UPDATE public.user_stats SET gold = gold - r.cost, updated_at = now() WHERE id = uid;
  UPDATE public.rewards SET redeemed_count = redeemed_count + 1 WHERE id = r.id RETURNING redeemed_count INTO r.redeemed_count;
  RETURN jsonb_build_object('ok', true, 'redeemed_count', r.redeemed_count);  -- no heatmap credit for spending gold
END $$;

CREATE OR REPLACE FUNCTION public.buy_tracker_potion() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE s public.user_stats%ROWTYPE; uid uuid := auth.uid(); healed integer;
BEGIN
  SELECT * INTO s FROM public.user_stats WHERE id = uid FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'unavailable'); END IF;
  IF s.hp >= s.hp_max THEN RETURN jsonb_build_object('ok', false, 'reason', 'full_hp'); END IF;
  IF s.gold < 10 THEN RETURN jsonb_build_object('ok', false, 'reason', 'insufficient_gold'); END IF;   -- TUNE: cost
  healed := LEAST(30, s.hp_max - s.hp);                                                                -- TUNE: heal amount
  UPDATE public.user_stats SET gold = gold - 10, hp = hp + healed, updated_at = now() WHERE id = uid;
  INSERT INTO public.tracker_events(user_id,date,type,hp_delta) VALUES (uid, public.tracker_today(), 'potion', healed);
  RETURN jsonb_build_object('ok', true, 'healed', healed);
END $$;

CREATE OR REPLACE FUNCTION public.tap_tracker_habit(p_habit uuid, p_dir text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE h public.habits%ROWTYPE; uid uuid := auth.uid(); today date := public.tracker_today();
BEGIN
  SELECT * INTO h FROM public.habits WHERE id = p_habit AND user_id = uid;
  IF NOT FOUND OR p_dir NOT IN ('positive','negative') OR (h.direction <> 'both' AND h.direction <> p_dir)
  THEN RETURN jsonb_build_object('ok', false); END IF;
  INSERT INTO public.habit_logs(user_id, habit_id, direction) VALUES (uid, h.id, p_dir);
  IF p_dir = 'positive' THEN
    PERFORM public.award_xp_gold(uid, h.xp_reward, h.gold_drop);
    INSERT INTO public.activity_log(user_id,date,count) VALUES (uid,today,1)
      ON CONFLICT (user_id,date) DO UPDATE SET count = public.activity_log.count + 1;
    INSERT INTO public.tracker_events(user_id,date,type,xp_delta) VALUES (uid,today,'habit_positive',h.xp_reward);
  ELSE
    PERFORM public.apply_hp_delta(uid, -h.hp_cost);
    INSERT INTO public.tracker_events(user_id,date,type,hp_delta) VALUES (uid,today,'habit_negative',-h.hp_cost);
  END IF;
  RETURN jsonb_build_object('ok', true);
END $$;

-- ============================================================ 6. Pomodoro
-- Focus sessions are server-timed. Break timers stay in the client.
CREATE TABLE IF NOT EXISTS public.focus_sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  daily_id     uuid REFERENCES public.dailies(id) ON DELETE SET NULL,
  subject      text,
  minutes      integer NOT NULL CHECK (minutes BETWEEN 5 AND 120),
  started_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  date         date
);
CREATE INDEX IF NOT EXISTS focus_sessions_user_date_idx ON public.focus_sessions (user_id, date);
ALTER TABLE public.focus_sessions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS focus_sessions_owner_select ON public.focus_sessions;
CREATE POLICY focus_sessions_owner_select ON public.focus_sessions FOR SELECT USING (user_id = auth.uid());
-- (no insert/update/delete policies: only the functions below can write)

CREATE OR REPLACE FUNCTION public.start_focus_session(p_daily uuid, p_minutes integer, p_subject text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE uid uuid := auth.uid(); sub text; sid uuid; st timestamptz;
BEGIN
  IF uid IS NULL OR p_minutes NOT BETWEEN 5 AND 120 THEN RETURN jsonb_build_object('ok', false); END IF;
  sub := p_subject;
  IF p_daily IS NOT NULL THEN
    SELECT COALESCE(p_subject, subject, title) INTO sub FROM public.dailies WHERE id = p_daily AND user_id = uid;
    IF NOT FOUND THEN RETURN jsonb_build_object('ok', false); END IF;
  END IF;
  DELETE FROM public.focus_sessions WHERE user_id = uid AND completed_at IS NULL;   -- abandon any open session
  INSERT INTO public.focus_sessions(user_id, daily_id, subject, minutes) VALUES (uid, p_daily, sub, p_minutes)
    RETURNING id, started_at INTO sid, st;
  RETURN jsonb_build_object('ok', true, 'id', sid, 'started_at', st);
END $$;

CREATE OR REPLACE FUNCTION public.complete_focus_session(p_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE f public.focus_sessions%ROWTYPE; d public.dailies%ROWTYPE; uid uuid := auth.uid(); today date := public.tracker_today();
        used integer; credit integer; g integer; dm integer; auto_done boolean := false;
BEGIN
  SELECT * INTO f FROM public.focus_sessions WHERE id = p_id AND user_id = uid AND completed_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'unavailable'); END IF;
  IF now() < f.started_at + make_interval(mins => f.minutes) - interval '5 seconds'
  THEN RETURN jsonb_build_object('ok', false, 'reason', 'too_early'); END IF;

  SELECT COALESCE(SUM(minutes), 0) INTO used FROM public.focus_sessions
   WHERE user_id = uid AND date = today AND completed_at IS NOT NULL;
  credit := LEAST(f.minutes, GREATEST(0, 120 - used));   -- TUNE: daily cap of 120 credited minutes
  g := credit / 25;                                      -- TUNE: 1 gold per 25 min; XP = 1 per minute
  UPDATE public.focus_sessions SET completed_at = now(), date = today WHERE id = f.id;
  PERFORM public.award_xp_gold(uid, credit, g);
  INSERT INTO public.activity_log(user_id,date,count) VALUES (uid,today,1)
    ON CONFLICT (user_id,date) DO UPDATE SET count = public.activity_log.count + 1;
  INSERT INTO public.tracker_events(user_id,date,type,xp_delta) VALUES (uid,today,'focus',credit);

  IF f.daily_id IS NOT NULL THEN
    SELECT * INTO d FROM public.dailies WHERE id = f.daily_id AND user_id = uid;
    IF FOUND AND d.focus_target_min IS NOT NULL THEN
      SELECT COALESCE(SUM(minutes), 0) INTO dm FROM public.focus_sessions
       WHERE user_id = uid AND daily_id = d.id AND date = today AND completed_at IS NOT NULL;
      IF dm >= d.focus_target_min THEN
        auto_done := COALESCE((public.complete_tracker_daily(d.id)->>'ok')::boolean, false);
      END IF;
    END IF;
  END IF;
  RETURN jsonb_build_object('ok', true, 'xp_gain', credit, 'gold_gain', g, 'daily_completed', auto_done);
END $$;

-- Cancellation is a separate owner-checked RPC because focus_sessions has no client write policies.
CREATE OR REPLACE FUNCTION public.cancel_focus_session(p_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE uid uuid := auth.uid();
BEGIN
  IF uid IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'unavailable'); END IF;
  DELETE FROM public.focus_sessions WHERE id = p_id AND user_id = uid AND completed_at IS NULL;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'unavailable'); END IF;
  RETURN jsonb_build_object('ok', true);
END $$;

-- ============================================================ 7. Permissions
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.complete_tracker_daily(uuid)', 'public.complete_tracker_assignment(uuid)',
    'public.apply_overdue_assignment_penalties(uuid)', 'public.redeem_tracker_reward(uuid)',
    'public.buy_tracker_potion()', 'public.tap_tracker_habit(uuid,text)',
    'public.start_focus_session(uuid,integer,text)', 'public.complete_focus_session(uuid)',
    'public.cancel_focus_session(uuid)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'public.award_xp_gold(uuid,integer,integer)', 'public.apply_hp_delta(uuid,integer)',
    'public.tracker_penalise_missed_dailies()'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
  END LOOP;
END $$;

-- ============================================================ 8. OPTIONAL lockdown (run ONLY after the React app uses the RPCs above)
-- Today the app can write user_stats / activity_log / tracker_events directly. Only logged-in users can write,
-- and only their own rows, so this protects against your own client bugs and console tampering, not strangers.
-- Running it BEFORE the app is updated will break habit taps, XP and gold.
--
-- DROP POLICY IF EXISTS stats_owner_insert  ON public.user_stats;
-- DROP POLICY IF EXISTS stats_owner_update  ON public.user_stats;
-- DROP POLICY IF EXISTS stats_owner_delete  ON public.user_stats;
-- DROP POLICY IF EXISTS activity_owner_insert ON public.activity_log;
-- DROP POLICY IF EXISTS activity_owner_update ON public.activity_log;
-- DROP POLICY IF EXISTS activity_owner_delete ON public.activity_log;
-- DROP POLICY IF EXISTS tracker_events_owner_all ON public.tracker_events;
-- CREATE POLICY tracker_events_owner_select ON public.tracker_events FOR SELECT USING (user_id = auth.uid());
