-- Fix for 20261201020000_contingency_shutdown.sql (found in production,
-- 2026-12-01): contingency_begin_execute read delivery_partners.id, but that
-- table's key is user_id. The function failed with "column d.id does not
-- exist" at the moment a shutdown should have run: nothing was set offline,
-- the countdown stayed stuck, and every status read returned an error.
--
-- This replaces the function with the right column, and adds one rule: a
-- countdown that nothing ran within 5 minutes of ending is dropped instead of
-- run late. Without that, the countdown stuck by the bug above would run the
-- moment this fix is applied, hours after it was armed.
--
-- The statement at the end drops any countdown already stuck that way, so
-- applying this file cannot itself start a shutdown.
--
-- Run after 20261201020000. Safe to run more than once. No backend deploy needed.

-- Runs the shutdown once the countdown is over: takes the snapshot and sets
-- every store and rider offline, in one transaction. Returns the event id
-- while there is cancelling left for the backend to do (also on a repeat
-- call, so an interrupted run is picked up), else NULL.
CREATE OR REPLACE FUNCTION public.contingency_begin_execute()
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  e public.contingency_events;
  v_stores INT;
  v_riders INT;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('near_and_now_contingency'));

  SELECT * INTO e FROM public.contingency_events
  WHERE status IN ('countdown', 'executing')
  LIMIT 1;

  IF e.id IS NULL THEN
    RETURN NULL;
  END IF;
  IF e.status = 'executing' THEN
    RETURN e.id;
  END IF;
  IF e.executes_at > NOW() THEN
    RETURN NULL;
  END IF;

  -- A countdown that nothing ran for 5 minutes is dropped, not run late. The
  -- scheduler runs a due shutdown within a minute, so one this old was
  -- blocked by an error; firing it whenever that clears, long after the three
  -- admins armed it, is not what they asked for. They can arm again.
  IF e.executes_at < NOW() - INTERVAL '5 minutes' THEN
    UPDATE public.contingency_events
    SET status = 'aborted', ended_at = NOW(),
        stats = stats || jsonb_build_object('aborted_reason', 'not run within 5 minutes of the countdown ending')
    WHERE id = e.id;
    RETURN NULL;
  END IF;

  INSERT INTO public.contingency_snapshot (event_id, kind, ref_id)
  SELECT e.id, 'store', s.id FROM public.stores s WHERE s.is_active IS TRUE
  ON CONFLICT DO NOTHING;
  INSERT INTO public.contingency_snapshot (event_id, kind, ref_id)
  SELECT e.id, 'rider', d.user_id FROM public.delivery_partners d WHERE d.is_online IS TRUE
  ON CONFLICT DO NOTHING;

  UPDATE public.stores SET is_active = FALSE WHERE is_active IS TRUE;
  GET DIAGNOSTICS v_stores = ROW_COUNT;
  UPDATE public.delivery_partners SET is_online = FALSE WHERE is_online IS TRUE;
  GET DIAGNOSTICS v_riders = ROW_COUNT;

  UPDATE public.contingency_events
  SET status = 'executing',
      executed_at = NOW(),
      stats = jsonb_build_object('stores_offline', v_stores, 'riders_offline', v_riders, 'orders_cancelled', 0, 'orders_failed', 0)
  WHERE id = e.id;

  RETURN e.id;
END;
$$;

REVOKE ALL ON FUNCTION public.contingency_begin_execute() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.contingency_begin_execute() TO service_role;

-- Drop a countdown left stuck by the bug (ended more than 5 minutes ago and never ran).
UPDATE public.contingency_events
SET status = 'aborted', ended_at = NOW(),
    stats = stats || jsonb_build_object('aborted_reason', 'stuck by the delivery_partners.id bug; dropped by migration 20261201040000')
WHERE status = 'countdown' AND executes_at < NOW() - INTERVAL '5 minutes';

NOTIFY pgrst, 'reload schema';
