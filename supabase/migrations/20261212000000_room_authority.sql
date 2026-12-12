CREATE TABLE public.room_authorities (
  room_key text COLLATE "C" PRIMARY KEY CHECK (length(room_key) BETWEEN 1 AND 128),
  room_id uuid UNIQUE NOT NULL,
  epoch bigint NOT NULL DEFAULT 0 CHECK (epoch >= 0)
);

ALTER TABLE public.room_authorities ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.room_authorities FROM PUBLIC, anon, authenticated, service_role;

DO $$
DECLARE
  extension_schema name;
BEGIN
  SELECT n.nspname INTO STRICT extension_schema
    FROM pg_extension e JOIN pg_namespace n ON e.extnamespace = n.oid
    WHERE e.extname = 'uuid-ossp';
  EXECUTE format($backfill$
    INSERT INTO public.room_authorities(room_key, room_id)
    SELECT COALESCE(matched.room_key, r.id::text), r.id
    FROM public.rooms r
    LEFT JOIN LATERAL (
      SELECT candidate AS room_key
      FROM (VALUES (r.code, 1), (CASE WHEN left(r.name, 5) = 'Room ' THEN substr(r.name, 6) END, 2)) AS keys(candidate, priority)
      WHERE length(candidate) BETWEEN 1 AND 128 AND
        CASE WHEN candidate ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          THEN candidate::uuid = r.id
          ELSE %I.uuid_generate_v5('1b671a64-40d5-491e-99b0-da01ff1f3341',candidate) = r.id
        END
      ORDER BY priority LIMIT 1
    ) matched ON true
    WHERE matched.room_key IS NOT NULL OR substr(r.id::text, 15, 1) <> '5'
  $backfill$, extension_schema);
END;
$$;

CREATE FUNCTION public.bind_room_key(p_key text, p_legacy_id uuid)
RETURNS public.room_authorities LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  binding public.room_authorities;
  candidate uuid := p_legacy_id;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(p_legacy_id::text));
  SELECT * INTO binding FROM public.room_authorities WHERE room_key = p_key FOR UPDATE;
  IF FOUND THEN RETURN binding; END IF;

  IF EXISTS (SELECT FROM public.room_authorities WHERE room_id = candidate) THEN
    LOOP
      candidate := gen_random_uuid();
      EXIT WHEN NOT EXISTS (SELECT FROM public.rooms WHERE id = candidate)
        AND NOT EXISTS (SELECT FROM public.room_authorities WHERE room_id = candidate);
    END LOOP;
  END IF;
  INSERT INTO public.room_authorities(room_key, room_id)
    VALUES (p_key, candidate) RETURNING * INTO binding;
  RETURN binding;
END;
$$;

CREATE FUNCTION public.read_room_snapshot(p_key text, p_legacy_id uuid)
RETURNS TABLE(state jsonb, epoch text, vacant boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH binding AS (
    SELECT a.room_id, a.epoch FROM public.room_authorities a WHERE a.room_key = p_key
    UNION ALL
    SELECT p_legacy_id, 0::bigint
      WHERE NOT EXISTS (SELECT FROM public.room_authorities a
        WHERE a.room_key = p_key OR a.room_id = p_legacy_id)
  )
  SELECT r.state, b.epoch::text, r.id IS NULL
    FROM binding b LEFT JOIN public.rooms r ON r.id = b.room_id
    WHERE r.id IS NOT NULL OR b.epoch > 0;
$$;

CREATE FUNCTION public.claim_room(
  p_key text, p_legacy_id uuid, p_epoch bigint, p_version bigint
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  binding public.room_authorities;
  stored_version bigint;
BEGIN
  binding := public.bind_room_key(p_key, p_legacy_id);
  SELECT COALESCE((state->>'version')::bigint, 1) INTO stored_version
    FROM public.rooms WHERE id = binding.room_id FOR UPDATE;
  IF binding.epoch IS DISTINCT FROM p_epoch OR stored_version IS DISTINCT FROM p_version THEN
    RAISE EXCEPTION 'Room changed during hydration' USING ERRCODE = '40001';
  END IF;
  UPDATE public.room_authorities SET epoch = epoch + 1
    WHERE room_key = p_key RETURNING epoch INTO binding.epoch;
  RETURN binding.epoch::text;
END;
$$;

ALTER FUNCTION public.sync_room_state(uuid,uuid,jsonb) RENAME TO write_room_projection;

CREATE FUNCTION public.commit_room_snapshot(p_room_id uuid, p_owner_id uuid, p_state jsonb)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  binding public.room_authorities;
  snapshot jsonb := p_state - 'roomKey' - 'storageEpoch';
BEGIN
  IF p_state ? 'roomKey' THEN
    binding := public.bind_room_key(p_state->>'roomKey', p_room_id);
    IF binding.epoch IS DISTINCT FROM COALESCE((p_state->>'storageEpoch')::bigint,0) THEN
      RETURN 'retired';
    END IF;
  ELSE
    PERFORM pg_advisory_xact_lock(hashtext(p_room_id::text));
    SELECT * INTO binding FROM public.room_authorities WHERE room_id = p_room_id FOR UPDATE;
    IF FOUND AND (binding.epoch > 0 OR binding.room_key <> p_room_id::text) THEN RETURN 'retired'; END IF;
    binding.room_id := p_room_id;
  END IF;

  IF EXISTS (SELECT FROM public.rooms WHERE id = binding.room_id
      AND (state->>'version')::bigint >= (snapshot->>'version')::bigint) THEN
    IF EXISTS (SELECT FROM public.rooms WHERE id = binding.room_id AND state = snapshot) THEN
      RETURN 'applied';
    END IF;
    RETURN 'covered';
  END IF;
  PERFORM public.write_room_projection(binding.room_id, p_owner_id, snapshot);
  IF EXISTS (SELECT FROM jsonb_array_elements(snapshot->'playlist') AS item
      JOIN public.playlist_items i ON i.id = (item->>'id')::uuid
      WHERE i.room_id <> binding.room_id) THEN
    RAISE EXCEPTION 'Playlist item belongs to another room' USING ERRCODE = '23505';
  END IF;
  RETURN 'applied';
END;
$$;

CREATE FUNCTION public.sync_room_state(p_room_id uuid, p_owner_id uuid, p_state jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM public.commit_room_snapshot(p_room_id, p_owner_id, p_state);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.bind_room_key(text,uuid),
  public.write_room_projection(uuid,uuid,jsonb),
  public.read_room_snapshot(text,uuid), public.claim_room(text,uuid,bigint,bigint),
  public.commit_room_snapshot(uuid,uuid,jsonb), public.sync_room_state(uuid,uuid,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.read_room_snapshot(text,uuid),
  public.claim_room(text,uuid,bigint,bigint),
  public.commit_room_snapshot(uuid,uuid,jsonb), public.sync_room_state(uuid,uuid,jsonb) TO service_role;
