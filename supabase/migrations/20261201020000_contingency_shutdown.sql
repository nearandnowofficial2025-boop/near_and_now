-- Emergency shutdown ("contingency").
--
-- Three different admins (role admin or super_admin) must each arm it, all
-- within 10 minutes of each other. The third arming starts a 30-second
-- countdown that any of those admins can still abort. When it runs out:
--   * every store goes offline (stores.is_active = false)
--   * every rider goes offline (delivery_partners.is_online = false)
--   * every open order is cancelled, with its refund, by the backend
--     (databaseService.cancelOrder, the same path as an admin cancel)
--   * no new order can be placed, and no store or rider can go online
-- until an admin presses Master Reset. The reset lifts the block and puts the
-- stores that were online before back online. Riders go online themselves.
-- Cancelled orders stay cancelled.
--
-- State lives in three service_role-only tables. The backend calls the
-- functions below (routes under /api/admin/contingency); clients never touch
-- the tables. The three triggers at the end are the backstop that makes the
-- block hold for every writer, including the admin panel's direct writes.
--
-- Apply BEFORE deploying the backend that calls it (the backend treats a
-- missing function as "no shutdown", so the other order is safe too, the
-- feature just stays off). Safe to run more than once.

CREATE TABLE IF NOT EXISTS public.contingency_events (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- arming -> countdown -> executing -> active -> reset
  --        \-> expired     \-> aborted
  status        TEXT NOT NULL CHECK (status IN ('arming', 'countdown', 'executing', 'active', 'aborted', 'expired', 'reset')),
  started_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),  -- first arming
  countdown_at  TIMESTAMPTZ NULL,                    -- third arming
  executes_at   TIMESTAMPTZ NULL,                    -- countdown_at + 30 s
  executed_at   TIMESTAMPTZ NULL,                    -- stores and riders set offline
  completed_at  TIMESTAMPTZ NULL,                    -- last open order cancelled
  ended_at      TIMESTAMPTZ NULL,
  ended_by      UUID NULL REFERENCES public.admins(id) ON DELETE SET NULL,
  stats         JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- At most one event is ever in progress.
CREATE UNIQUE INDEX IF NOT EXISTS contingency_events_one_live
  ON public.contingency_events ((TRUE))
  WHERE status IN ('arming', 'countdown', 'executing', 'active');

CREATE TABLE IF NOT EXISTS public.contingency_votes (
  event_id  UUID NOT NULL REFERENCES public.contingency_events(id) ON DELETE CASCADE,
  admin_id  UUID NOT NULL REFERENCES public.admins(id) ON DELETE CASCADE,
  voted_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, admin_id)
);

-- Who was online when the shutdown ran, so Master Reset can put the stores back.
CREATE TABLE IF NOT EXISTS public.contingency_snapshot (
  event_id  UUID NOT NULL REFERENCES public.contingency_events(id) ON DELETE CASCADE,
  kind      TEXT NOT NULL CHECK (kind IN ('store', 'rider')),
  ref_id    UUID NOT NULL,
  PRIMARY KEY (event_id, kind, ref_id)
);

ALTER TABLE public.contingency_events   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contingency_votes    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contingency_snapshot ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.contingency_events, public.contingency_votes, public.contingency_snapshot FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.contingency_events, public.contingency_votes, public.contingency_snapshot TO service_role;

-- True from the moment the countdown runs out until Master Reset.
CREATE OR REPLACE FUNCTION public.contingency_is_active()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM public.contingency_events WHERE status IN ('executing', 'active'))
$$;

-- Armings older than 10 minutes lapse; an arming event with none left expires.
CREATE OR REPLACE FUNCTION public.contingency_expire_stale()
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM public.contingency_votes v
  USING public.contingency_events e
  WHERE e.id = v.event_id
    AND e.status = 'arming'
    AND v.voted_at < NOW() - INTERVAL '10 minutes';

  UPDATE public.contingency_events e
  SET status = 'expired', ended_at = NOW()
  WHERE e.status = 'arming'
    AND NOT EXISTS (SELECT 1 FROM public.contingency_votes v WHERE v.event_id = e.id);
END;
$$;

-- The current state as the admin panel and the KeepCheck app read it.
-- status is 'idle' when nothing is in progress.
CREATE OR REPLACE FUNCTION public.contingency_state()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  e public.contingency_events;
BEGIN
  PERFORM public.contingency_expire_stale();

  SELECT * INTO e FROM public.contingency_events
  WHERE status IN ('arming', 'countdown', 'executing', 'active')
  LIMIT 1;

  IF e.id IS NULL THEN
    RETURN jsonb_build_object(
      'status', 'idle',
      'votes', '[]'::jsonb,
      'votes_needed', 3,
      'window_seconds', 600,
      'countdown_seconds', 30,
      'server_time', NOW(),
      -- The last finished event, for "last reset by ... at ...".
      'last', (
        SELECT jsonb_build_object(
          'status', l.status, 'ended_at', l.ended_at, 'executed_at', l.executed_at, 'stats', l.stats,
          'ended_by_name', (SELECT a.full_name FROM public.admins a WHERE a.id = l.ended_by)
        )
        FROM public.contingency_events l
        WHERE l.status IN ('reset', 'aborted')
        ORDER BY l.ended_at DESC NULLS LAST
        LIMIT 1
      )
    );
  END IF;

  RETURN jsonb_build_object(
    'status', e.status,
    'event_id', e.id,
    'votes', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'admin_id', v.admin_id,
               'name', COALESCE(a.full_name, a.email, 'Admin'),
               'voted_at', v.voted_at,
               'expires_at', v.voted_at + INTERVAL '10 minutes'
             ) ORDER BY v.voted_at)
      FROM public.contingency_votes v
      LEFT JOIN public.admins a ON a.id = v.admin_id
      WHERE v.event_id = e.id
    ), '[]'::jsonb),
    'votes_needed', 3,
    'window_seconds', 600,
    'countdown_seconds', 30,
    'started_at', e.started_at,
    'countdown_at', e.countdown_at,
    'executes_at', e.executes_at,
    'executed_at', e.executed_at,
    'completed_at', e.completed_at,
    'stats', e.stats,
    'server_time', NOW()
  );
END;
$$;

-- One admin arms the shutdown (or refreshes their arming). The third live
-- arming from a different admin starts the countdown.
CREATE OR REPLACE FUNCTION public.contingency_vote(p_admin_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  e public.contingency_events;
  v_count INT;
BEGIN
  -- One at a time: three admins pressing together must not start two events.
  PERFORM pg_advisory_xact_lock(hashtext('near_and_now_contingency'));

  IF NOT EXISTS (
    SELECT 1 FROM public.admins a
    WHERE a.id = p_admin_id AND a.status = 'active' AND a.role IN ('super_admin', 'admin')
  ) THEN
    RAISE EXCEPTION 'NOT_ALLOWED: only an active admin or super admin can arm the shutdown' USING ERRCODE = '42501';
  END IF;

  PERFORM public.contingency_expire_stale();

  SELECT * INTO e FROM public.contingency_events
  WHERE status IN ('arming', 'countdown', 'executing', 'active')
  LIMIT 1;

  IF e.id IS NOT NULL AND e.status <> 'arming' THEN
    RETURN public.contingency_state();  -- already counting down or shut down
  END IF;

  IF e.id IS NULL THEN
    INSERT INTO public.contingency_events (status) VALUES ('arming') RETURNING * INTO e;
  END IF;

  INSERT INTO public.contingency_votes (event_id, admin_id) VALUES (e.id, p_admin_id)
  ON CONFLICT (event_id, admin_id) DO UPDATE SET voted_at = NOW();

  SELECT count(*) INTO v_count FROM public.contingency_votes WHERE event_id = e.id;
  IF v_count >= 3 THEN
    UPDATE public.contingency_events
    SET status = 'countdown', countdown_at = NOW(), executes_at = NOW() + INTERVAL '30 seconds'
    WHERE id = e.id;
  END IF;

  RETURN public.contingency_state();
END;
$$;

-- While arming: the admin takes their arming back. During the countdown: aborts it.
CREATE OR REPLACE FUNCTION public.contingency_withdraw(p_admin_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  e public.contingency_events;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('near_and_now_contingency'));

  SELECT * INTO e FROM public.contingency_events
  WHERE status IN ('arming', 'countdown', 'executing', 'active')
  LIMIT 1;

  IF e.id IS NULL THEN
    RETURN public.contingency_state();
  END IF;
  IF e.status IN ('executing', 'active') THEN
    RAISE EXCEPTION 'TOO_LATE: the shutdown has already run; use Master Reset' USING ERRCODE = 'P0001';
  END IF;

  IF e.status = 'countdown' THEN
    -- executes_at has passed but nothing has run it yet: it is still abortable,
    -- and aborting wins (contingency_begin_execute takes the same lock).
    UPDATE public.contingency_events
    SET status = 'aborted', ended_at = NOW(), ended_by = p_admin_id
    WHERE id = e.id;
  ELSE
    DELETE FROM public.contingency_votes WHERE event_id = e.id AND admin_id = p_admin_id;
  END IF;

  RETURN public.contingency_state();
END;
$$;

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

-- The backend reports each batch of cancellations; p_done marks the last one.
CREATE OR REPLACE FUNCTION public.contingency_record_progress(p_event_id UUID, p_cancelled INT, p_failed INT, p_done BOOLEAN)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.contingency_events
  SET stats = stats || jsonb_build_object(
        'orders_cancelled', COALESCE((stats ->> 'orders_cancelled')::int, 0) + GREATEST(p_cancelled, 0),
        -- Not added up: the same stuck order would be counted on every pass.
        'orders_failed', GREATEST(p_failed, 0)
      ),
      status = CASE WHEN p_done THEN 'active' ELSE status END,
      completed_at = CASE WHEN p_done THEN NOW() ELSE completed_at END
  WHERE id = p_event_id AND status = 'executing';
END;
$$;

-- Master Reset: ends the shutdown and puts back online the stores that were
-- online before it and are still approved. Returns the new state plus
-- stores_restored.
CREATE OR REPLACE FUNCTION public.contingency_reset(p_admin_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  e public.contingency_events;
  v_restored INT := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('near_and_now_contingency'));

  IF NOT EXISTS (
    SELECT 1 FROM public.admins a
    WHERE a.id = p_admin_id AND a.status = 'active' AND a.role IN ('super_admin', 'admin')
  ) THEN
    RAISE EXCEPTION 'NOT_ALLOWED: only an active admin or super admin can reset the shutdown' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO e FROM public.contingency_events
  WHERE status IN ('executing', 'active')
  LIMIT 1;

  IF e.id IS NULL THEN
    RETURN public.contingency_state() || jsonb_build_object('stores_restored', 0);
  END IF;

  -- First, so the go-online trigger below lets the stores back.
  UPDATE public.contingency_events
  SET status = 'reset', ended_at = NOW(), ended_by = p_admin_id
  WHERE id = e.id;

  UPDATE public.stores s
  SET is_active = TRUE
  FROM public.contingency_snapshot n
  WHERE n.event_id = e.id AND n.kind = 'store' AND n.ref_id = s.id
    AND s.is_active IS NOT TRUE
    AND s.is_approved IS TRUE
    AND s.deleted_at IS NULL;
  GET DIAGNOSTICS v_restored = ROW_COUNT;

  UPDATE public.contingency_events
  SET stats = stats || jsonb_build_object('stores_restored', v_restored)
  WHERE id = e.id;

  RETURN public.contingency_state() || jsonb_build_object('stores_restored', v_restored);
END;
$$;

-- ---------------------------------------------------------------- the block
-- While a shutdown is on: no new order, no store or rider going online. These
-- hold whoever is writing (backend, admin panel, SQL editor).

CREATE OR REPLACE FUNCTION public.contingency_block_while_active()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF public.contingency_is_active() THEN
    RAISE EXCEPTION 'PLATFORM_SHUTDOWN: Near & Now is temporarily closed. Please try again later.'
      USING ERRCODE = 'P0001', HINT = 'platform_shutdown';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS contingency_block_new_orders ON public.customer_orders;
CREATE TRIGGER contingency_block_new_orders
  BEFORE INSERT ON public.customer_orders
  FOR EACH ROW EXECUTE FUNCTION public.contingency_block_while_active();

DROP TRIGGER IF EXISTS contingency_block_store_online ON public.stores;
CREATE TRIGGER contingency_block_store_online
  BEFORE UPDATE OF is_active ON public.stores
  FOR EACH ROW
  WHEN (NEW.is_active IS TRUE AND OLD.is_active IS DISTINCT FROM TRUE)
  EXECUTE FUNCTION public.contingency_block_while_active();

DROP TRIGGER IF EXISTS contingency_block_rider_online ON public.delivery_partners;
CREATE TRIGGER contingency_block_rider_online
  BEFORE UPDATE OF is_online ON public.delivery_partners
  FOR EACH ROW
  WHEN (NEW.is_online IS TRUE AND OLD.is_online IS DISTINCT FROM TRUE)
  EXECUTE FUNCTION public.contingency_block_while_active();

REVOKE ALL ON FUNCTION public.contingency_is_active() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.contingency_expire_stale() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.contingency_state() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.contingency_vote(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.contingency_withdraw(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.contingency_begin_execute() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.contingency_record_progress(UUID, INT, INT, BOOLEAN) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.contingency_reset(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.contingency_block_while_active() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.contingency_is_active() TO service_role;
GRANT EXECUTE ON FUNCTION public.contingency_expire_stale() TO service_role;
GRANT EXECUTE ON FUNCTION public.contingency_state() TO service_role;
GRANT EXECUTE ON FUNCTION public.contingency_vote(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.contingency_withdraw(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.contingency_begin_execute() TO service_role;
GRANT EXECUTE ON FUNCTION public.contingency_record_progress(UUID, INT, INT, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.contingency_reset(UUID) TO service_role;

NOTIFY pgrst, 'reload schema';
