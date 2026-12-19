-- Reset and every financial writer share an owner lock. Generation zero
-- is the only ledger which can accept pre-generation clients.
create table public.ledger_generations (
  user_id uuid primary key references auth.users(id) on delete cascade,
  generation bigint not null check (generation >= 0)
);
alter table public.ledger_generations enable row level security;
revoke all on public.ledger_generations from public,anon,authenticated;

create function public.ledger_generation_capabilities() returns integer language sql stable set search_path='' as $$select 1$$;
create function public.ledger_generation() returns jsonb language sql security definer set search_path='' as $$
 select jsonb_build_object('owner',auth.uid(),'generation',
    coalesce((select generation from public.ledger_generations where user_id=auth.uid()),0))
$$;
create function public.require_ledger_generation() returns void language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); expected bigint; headers jsonb:=nullif(current_setting('request.headers',true),'')::jsonb;
begin
  if uid is null then raise exception 'Login required' using errcode='42501'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,7107));
  expected:=(public.ledger_generation()->>'generation')::bigint;
  if coalesce(headers->>'x-tin-generation','0')<>expected::text or
     ((expected>0 or headers ? 'x-tin-generation') and headers->>'x-tin-owner' is distinct from uid::text)
  then raise exception 'Ledger reset. Refresh before saving.' using errcode='PT409'; end if;
end $$;
create function public.guard_ledger_generation() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if auth.uid() is not null then perform public.require_ledger_generation(); end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;
do $$
declare t text;
begin
  foreach t in array array['entries','recurring_templates','envelopes','categories','checkin_days','streak_saves'] loop
    execute format('create trigger check_ledger_generation before insert or update or delete on public.%I for each row execute function public.guard_ledger_generation()',t);
  end loop;
end $$;

alter function public.reset_account() rename to reset_account_before_generation;
alter function public.apply_financial_operation(jsonb) rename to apply_financial_operation_before_generation;
create function public.reset_account() returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb; next_generation bigint;
begin
  perform public.require_ledger_generation();
  result:=public.reset_account_before_generation();
  insert into public.ledger_generations as g values(auth.uid(),1)
    on conflict(user_id) do update set generation=g.generation+1 returning generation into next_generation;
  return result || jsonb_build_object('generation',next_generation);
end $$;
create function public.apply_financial_operation(p_operation jsonb) returns void language plpgsql security definer set search_path='' as $$
begin
  perform public.require_ledger_generation();
  perform public.apply_financial_operation_before_generation(p_operation);
end $$;
revoke all on function public.require_ledger_generation(),public.guard_ledger_generation(),
  public.reset_account_before_generation(),public.apply_financial_operation_before_generation(jsonb) from public,anon,authenticated;
revoke all on function public.ledger_generation_capabilities(),public.ledger_generation(),public.reset_account(),public.apply_financial_operation(jsonb) from public,anon;
grant execute on function public.ledger_generation_capabilities(),public.ledger_generation(),public.reset_account(),public.apply_financial_operation(jsonb) to authenticated;
