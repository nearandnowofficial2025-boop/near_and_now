-- One checkout, one order, also when the customer pays again later.
--
-- claim_order_placement forgot a checkout too soon:
--   * a finished claim guarded for 2 minutes. If the order was placed but the
--     answer never reached the phone, tapping Pay again after that placed a
--     second order, although the app sent the same Idempotency-Key;
--   * an unfinished claim could be taken over after 60 seconds without telling
--     the caller. If the first attempt had written its order (its answer from
--     the database was lost), the second attempt placed another one.
--
-- Now:
--   * a checkout the app names itself (claim_key 'key:...') is remembered for
--     24 hours and always answered with its order. The app makes a new key for
--     every new checkout, so ordering the same cart again is not affected;
--   * a checkout known only by its cart ('cart:...', older apps) keeps the old
--     2 minutes: the same cart later is a new order;
--   * a takeover returns out_unfinished_since, when the first attempt without
--     a known end started, so the backend looks for its order first;
--   * a claim whose order was cancelled can be taken at once, by one caller.
--
-- Safe to apply before or after the backend that uses it: the older backend
-- ignores the new column, and the newer one works without it.

begin;

alter table public.order_placement_claims add column if not exists unfinished_since timestamptz;
comment on column public.order_placement_claims.unfinished_since is
  'Set on a takeover: when the first attempt that never reported how it ended started.';

-- The result has a new column, which "create or replace" cannot do.
drop function if exists public.claim_order_placement(uuid, text);

create function public.claim_order_placement(p_customer_id uuid, p_claim_key text)
returns table (out_claimed boolean, out_order_id uuid, out_unfinished_since timestamptz)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_named boolean := p_claim_key like 'key:%';
  v_taken boolean := false;
  v_unfinished_since timestamptz;
begin
  delete from public.order_placement_claims c
   where c.customer_id = p_customer_id
     and c.created_at < now() - case when c.claim_key like 'key:%' then interval '24 hours' else interval '10 minutes' end;

  select coalesce(c.unfinished_since, c.created_at) into v_unfinished_since
    from public.order_placement_claims c
   where c.customer_id = p_customer_id
     and c.claim_key = p_claim_key
     and c.order_id is null;

  insert into public.order_placement_claims as c (customer_id, claim_key, order_id, created_at)
  values (p_customer_id, p_claim_key, null, now())
  on conflict (customer_id, claim_key) do update
     set created_at = now(), order_id = null, unfinished_since = v_unfinished_since
   where (c.order_id is null and c.created_at < now() - interval '60 seconds')
      or (c.order_id is not null and not v_named and c.created_at < now() - interval '120 seconds')
      or exists (select 1 from public.customer_orders o where o.id = c.order_id and o.status = 'order_cancelled')
  returning true into v_taken;

  if coalesce(v_taken, false) then
    return query select true, null::uuid, v_unfinished_since;
  else
    return query
      select false, c.order_id, null::timestamptz
        from public.order_placement_claims c
       where c.customer_id = p_customer_id and c.claim_key = p_claim_key;
  end if;
end;
$$;

revoke all on function public.claim_order_placement(uuid, text) from public, anon, authenticated;
grant execute on function public.claim_order_placement(uuid, text) to service_role;

comment on table public.order_placement_claims is
  'One row per checkout attempt in progress or finished. order_id is null while the order is being placed. Kept 24 hours when the app names the checkout (key:...), 10 minutes otherwise.';

commit;
