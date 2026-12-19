-- Monthly schedules keep their original shape. Cycle and start date are immutable.
begin;
alter function public.validate_schedule_event_before_finite(jsonb,uuid) rename to validate_schedule_event_base;
create function public.validate_schedule_event_before_finite(e jsonb,p_uid uuid) returns void language plpgsql set search_path='' as $$
begin
  if e ? 'cycle' and (
    e->>'type' is distinct from 'schedule' or e->>'kind' is distinct from 'subscription'
    or e->>'legacy_template_id' is not null
    or coalesce(e->>'cycle','') not in ('weekly','quarterly','yearly')
    or (e->>'cycle'='weekly' and (e->>'day')::integer <> extract(day from (e->>'start_on')::date))
  ) then raise exception 'Invalid subscription cycle' using errcode='23514'; end if;
  perform public.validate_schedule_event_base(e-'cycle',p_uid);
end $$;
revoke all on function public.validate_schedule_event_before_finite(jsonb,uuid) from public,anon,authenticated;

-- Keep the 013 history checks, including linked payments and immutable revision fields.
create or replace function public.validate_schedule_history_before_terms(p_uid uuid) returns void language plpgsql set search_path='' as $$
declare e jsonb; old jsonb; d jsonb; o jsonb; a jsonb; month text; idx integer; total numeric; expected numeric;
begin
  if exists(select 1 from public.ledger_audit where user_id=p_uid and details ? 'schedules' and jsonb_typeof(details->'schedules') is distinct from 'array') then raise exception 'Invalid schedule history' using errcode='23514'; end if;
  if exists(select 1 from public.schedule_events(p_uid) ev group by ev->>'id' having count(*)>1) or exists(select 1 from public.schedule_events(p_uid) ev group by ev->>'key',ev->>'previous_event_id' having count(*)>1) then raise exception 'Conflicting schedule history' using errcode='23514'; end if;
  if exists(with recursive walk as (select ev->>'id' root,ev->>'previous_event_id' parent,array[ev->>'id'] path from public.schedule_events(p_uid) ev union all select w.root,ev->>'previous_event_id',w.path||(ev->>'id') from walk w join public.schedule_events(p_uid) ev on ev->>'id'=w.parent where not (ev->>'id'=any(w.path))) select 1 from walk where parent=any(path)) then raise exception 'Schedule cycle' using errcode='23514'; end if;
  for e in select * from public.schedule_events(p_uid) loop
    perform public.validate_schedule_event(e,p_uid);
    select p into old from public.schedule_events(p_uid) p where p->>'id'=e->>'previous_event_id';
    if e->>'previous_event_id' is not null and (old is null or old->>'key'<>e->>'key') then raise exception 'Missing schedule revision' using errcode='23514'; end if;
    if e->>'type'='schedule' and old is not null and ((old-array['id','previous_event_id','name','category_id','money_type','day','effective_month','state','amounts','fees'])<>(e-array['id','previous_event_id','name','category_id','money_type','day','effective_month','state','amounts','fees']) or old->>'effective_month'>e->>'effective_month' or old->>'state'='canceled' or jsonb_array_length(old->'amounts')<>jsonb_array_length(e->'amounts')) then raise exception 'Invalid prospective terms' using errcode='23514'; end if;
    if e->>'type'='occurrence' then
      select x into d from public.schedule_events(p_uid) x where x->>'type'='schedule' and x->>'id'=e->>'definition_id' and x->>'schedule_id'=e->>'schedule_id';
      if d is null or d->>'state'<>'active' then raise exception 'Missing occurrence definition' using errcode='23514'; end if;
      if d->>'cycle'='weekly' then
        if e->>'period' is distinct from e->>'due_on' or ((e->>'due_on')::date-(d->>'start_on')::date)%7<>0 then
          raise exception 'Invalid weekly period' using errcode='23514';
        end if;
        idx:=0;
      elsif d->>'kind'='subscription' then
        if coalesce(e->>'period','') !~ '^(20[0-9]{2}|21[0-9]{2})-(0[1-9]|1[0-2])$' then raise exception 'Invalid due month' using errcode='23514'; end if;
        month:=e->>'period'; idx:=0;
        if d->>'cycle' in ('quarterly','yearly') and (
          (left(month,4)::integer-left(d->>'start_on',4)::integer)*12 +
          right(month,2)::integer-substr(d->>'start_on',6,2)::integer
        ) % (case d->>'cycle' when 'quarterly' then 3 else 12 end) <> 0 then
          raise exception 'Invalid renewal month' using errcode='23514';
        end if;
      else
        if coalesce(e->>'period','') !~ '^[1-9][0-9]{0,2}$' or (e->>'period')::integer>jsonb_array_length(d->'amounts') then raise exception 'Invalid term ordinal' using errcode='23514'; end if;
        idx:=(e->>'period')::integer-1; month:=to_char((left(d->>'start_on',7)||'-01')::date+idx*interval '1 month','YYYY-MM');
      end if;
      if (d->>'cycle' is distinct from 'weekly' and e->>'due_on'<>public.schedule_due(month||'-01',(d->>'day')::integer)) or e->'amount_centavos'<>d->'amounts'->idx or e->'fee_centavos'<>d->'fees'->idx or e->>'due_on'<d->>'start_on' or e->>'due_on'<d->>'cutover_on' then raise exception 'Due snapshot differs from terms' using errcode='23514'; end if;
      if not exists(select 1 from public.schedule_events(p_uid) h where h->>'previous_event_id'=e->>'id') and public.schedule_paid(p_uid,e->>'key','infinity')>(e->>'amount_centavos')::numeric+(e->>'fee_centavos')::numeric then raise exception 'Payment exceeds remaining amount' using errcode='23514'; end if;
    elsif e->>'type' in ('reservation','resolution') then
      if not exists(select 1 from public.schedule_heads(p_uid) x where x->>'type'='occurrence' and x->>'key'=e->>'occurrence_key') then raise exception 'Missing saved occurrence' using errcode='23514'; end if;
    elsif e->>'type'='payment' then
      select sum((x->>'amount_centavos')::numeric) into total from jsonb_array_elements(e->'allocations') x;
      if not exists(select 1 from public.entries r where r.user_id=p_uid and coalesce(r.financial->>'chain_id',r.group_id::text)=e->>'purchase_chain_id') or exists(select 1 from public.entries r where r.user_id=p_uid and coalesce(r.financial->>'chain_id',r.group_id::text)=e->>'purchase_chain_id' and coalesce(r.financial->>'intent',case r.kind when 'expense' then 'purchase' end) is distinct from 'purchase') or exists(select 1 from public.entries r where r.user_id=p_uid and coalesce(r.financial->>'chain_id',r.group_id::text)=e->>'purchase_chain_id' group by r.group_id having sum(-amount_centavos)<>total) then raise exception 'Payment must match actual expense' using errcode='23514'; end if;
      for a in select * from jsonb_array_elements(e->'allocations') loop
        select x into o from public.schedule_heads(p_uid) x where x->>'type'='occurrence' and x->>'key'=a->>'occurrence_key';
        select x into d from public.schedule_events(p_uid) x where x->>'id'=o->>'definition_id';
        if d is null or exists(select 1 from public.entries r where r.user_id=p_uid and coalesce(r.financial->>'chain_id',r.group_id::text)=e->>'purchase_chain_id' and r.envelope_id::text<>d->>'envelope_id') then raise exception 'Foreign payment allocation' using errcode='23514'; end if;
      end loop;
      if exists(select 1 from public.goal_events(p_uid) g where g->>'type'='purchase' and g->>'purchase_chain_id'=e->>'purchase_chain_id') then raise exception 'Payment already consumes a goal hold' using errcode='23514'; end if;
    end if;
  end loop;
  if exists(select 1 from public.schedule_heads(p_uid) h where h->>'type'='schedule' and h->>'legacy_template_id' is not null group by h->>'legacy_template_id' having count(*)>1) then raise exception 'Template already converted' using errcode='23514'; end if;
end $$;


create function public.subscription_cycles_capabilities() returns integer language sql stable set search_path='' as $$select 1$$;
revoke all on function public.subscription_cycles_capabilities() from public,anon;
grant execute on function public.subscription_cycles_capabilities() to authenticated;
notify pgrst,'reload schema';
commit;
