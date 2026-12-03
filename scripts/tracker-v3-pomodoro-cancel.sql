-- Tracker v3 follow-up: install Pomodoro cancellation on databases that already
-- ran tracker-v3-migration.sql before cancel_focus_session was added.
-- Run this file in the Supabase SQL Editor. It does not include the optional lockdown.

CREATE OR REPLACE FUNCTION public.cancel_focus_session(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  uid uuid := auth.uid();
BEGIN
  IF uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'unavailable');
  END IF;

  DELETE FROM public.focus_sessions
   WHERE id = p_id
     AND user_id = uid
     AND completed_at IS NULL;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'unavailable');
  END IF;

  RETURN jsonb_build_object('ok', true);
END;
$$;

REVOKE ALL ON FUNCTION public.cancel_focus_session(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_focus_session(uuid) TO authenticated;
