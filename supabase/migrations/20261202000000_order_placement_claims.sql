-- Stops one checkout from becoming two orders.
--
-- The customer app gives up on "Place order" after 30 seconds and tells the
-- customer to try again, while the server may still be finishing the first
-- attempt. The only guard was a read ("is there an identical order from the
-- last 30 seconds?") made before the insert, so two attempts running at the
-- same moment each saw nothing and both placed an order.
--
-- A claim is one row per customer and cart (or per Idempotency-Key, when the
-- app sends one). The primary key makes taking it atomic: only one attempt
-- gets the claim, the other is told which order the first one placed.
--
-- Safe to apply before or after the backend that uses it: until this exists
-- the backend falls back to the old 30-second check.

create table if not exists public.order_placement_claims (
  customer_id uuid not null,
  claim_key   text not null,
  order_id    uuid,
  created_at  timestamptz not null default now(),
  primary key (customer_id, claim_key)
);

comment on table public.order_placement_claims is
  'One row per checkout attempt in progress or just finished. order_id is null while the order is being placed.';

alter table public.order_placement_claims enable row level security;
revoke all on public.order_placement_claims from anon, authenticated;
grant select, insert, update, delete on public.order_placement_claims to service_role;

-- Takes the claim, or says who has it.
--   out_claimed = true : the caller places the order.
--   out_claimed = false: another attempt has it; out_order_id is its order,
--                        or null while that attempt is still running.
-- A claim still in progress after 60 seconds belongs to a request that died
-- and can be taken over. A finished claim guards for 2 minutes.
create or replace function public.claim_order_placement(p_customer_id uuid, p_claim_key text)
returns table (out_claimed boolean, out_order_id uuid)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_taken boolean := false;
begin
  delete from public.order_placement_claims c
   where c.customer_id = p_customer_id
     and c.created_at < now() - interval '10 minutes';

  insert into public.order_placement_claims as c (customer_id, claim_key, order_id, created_at)
  values (p_customer_id, p_claim_key, null, now())
  on conflict (customer_id, claim_key) do update
     set created_at = now(), order_id = null
   where (c.order_id is null and c.created_at < now() - interval '60 seconds')
      or (c.order_id is not null and c.created_at < now() - interval '120 seconds')
  returning true into v_taken;

  if coalesce(v_taken, false) then
    return query select true, null::uuid;
  else
    return query
      select false, c.order_id
        from public.order_placement_claims c
       where c.customer_id = p_customer_id and c.claim_key = p_claim_key;
  end if;
end;
$$;

revoke all on function public.claim_order_placement(uuid, text) from public, anon, authenticated;
grant execute on function public.claim_order_placement(uuid, text) to service_role;
