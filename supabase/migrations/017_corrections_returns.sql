-- Retain the existing validation and privilege chain. Only live links
-- block a reversal. Principal and its debt close in one command.
create or replace function public.guard_financial_entry() returns trigger language plpgsql security definer set search_path = '' as $$
declare g public.ledger_groups; existing public.entries;
begin
  -- Write compatibility guard, not authorization: RLS and the RPC still enforce
  -- ownership and semantics. Old cached clients must not run void-then-insert
  -- corrections beside the new atomic protocol. Current clients also stamp
  -- this header when replaying historical outbox payloads.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(new.user_id::text,7107));
  -- Expand first: an account that has never used the new financial protocol
  -- may keep using its deployed legacy client during the migration/deploy gap.
  -- The first new financial record or budget plan closes that compatibility
  -- window atomically under the same owner lock. Refresh replays old outboxes
  -- with protocol 2; no financial meaning is ever stripped.
  if auth.uid() is not null and coalesce(nullif(current_setting('request.headers',true),'')::jsonb->>'x-client-info','')<>'tin-ledger/2'
    and (exists(select 1 from public.entries where user_id=new.user_id and financial is not null)
      or exists(select 1 from public.ledger_audit where user_id=new.user_id and details ? 'budget')) then
    raise exception 'Refresh Tin before writing to the upgraded ledger' using errcode='P0001';
  end if;
  if tg_op = 'INSERT' then
    select * into existing from public.entries where id = new.id;
    if found then
      if existing.user_id <> new.user_id then raise exception 'Entry ownership conflict' using errcode='23514'; end if;
      return new; -- ON CONFLICT DO NOTHING remains compatible with old outboxes.
    end if;
    select * into g from public.ledger_groups where id=new.group_id and user_id=new.user_id;
    if not found then
      if new.financial is not null then raise exception 'Financial command required' using errcode='23514'; end if;
      insert into public.ledger_groups(id,user_id) values(new.group_id,new.user_id) returning * into g;
    end if;
    if g.metadata is distinct from new.financial or g.created_xid <> txid_current() then
      raise exception 'Immutable group conflict' using errcode='23514';
    end if;
  else
    if new.voided_at is not distinct from old.voided_at and new.void_reason is not distinct from old.void_reason then return new; end if;
    if exists(select 1 from public.entries where user_id=new.user_id and voided_at is null and financial->>'origin_group_id'=new.group_id::text)
      or exists(select 1 from public.obligations where user_id=new.user_id and origin_group_id=new.group_id and voided_at is null) then
      raise exception 'Resolve linked activity first' using errcode='23514';
    end if;
    if new.voided_at is null and exists(select 1 from public.ledger_groups where user_id=new.user_id and corrects_group_id=new.group_id) then
      raise exception 'Superseded originals cannot be restored' using errcode='23514';
    end if;
  end if;
  return new;
end $$;

create or replace function public.validate_financial_ledger(p_uid uuid) returns void language plpgsql set search_path = '' as $$
declare g record; m jsonb; n bigint; total numeric; c record; recovered numeric; reserved numeric; gross numeric;
begin
  for g in select group_id, min(kind) kind, count(*) n, sum(amount_centavos) total,
    count(distinct envelope_id) envelopes, count(distinct coalesce(money_type,'untagged')) accounts,
    count(distinct occurred_at) times, count(distinct kind) kinds, count(distinct coalesce(note,'')) notes,
    count(*) filter(where voided_at is null) active, count(*) filter(where amount_centavos>0) positives,
    count(distinct financial) meanings, bool_and(money_type is not null) tagged
    from public.entries where user_id=p_uid group by group_id
  loop
    if g.active <> 0 and g.active <> g.n then raise exception 'Partial group void' using errcode='23514'; end if;
    select metadata into m from public.ledger_groups where id=g.group_id and user_id=p_uid;
    if m is null then continue; end if;
    if g.meanings<>1 or g.times<>1 or g.notes<>1 or g.kinds<>1 then raise exception 'Inconsistent group' using errcode='23514'; end if;
    if m->>'intent' in ('ordinary_income','merchant_refund','expense_reimbursement','borrow_principal','principal_received') and (g.kind<>'income' or g.positives<>g.n) then raise exception 'Invalid incoming signs' using errcode='23514'; end if;
    if m->>'intent' in ('purchase','lend_principal','principal_paid') and (g.kind<>'expense' or g.positives<>0) then raise exception 'Invalid outgoing signs' using errcode='23514'; end if;
    if m->>'intent' in ('reconciliation','opening_balance') and g.kind<>'adjustment' then raise exception 'Invalid adjustment kind' using errcode='23514'; end if;
    if m->>'intent' in ('envelope_transfer','account_transfer','account_reclassification') then
      if g.kind<>'transfer' or g.n<>2 or g.total<>0 or g.positives<>1 then raise exception 'Unbalanced transfer' using errcode='23514'; end if;
      if m->>'intent'='envelope_transfer' and (g.envelopes<>2 or g.accounts<>1) then raise exception 'Invalid envelope transfer' using errcode='23514'; end if;
      if m->>'intent'<>'envelope_transfer' and (g.envelopes<>1 or g.accounts<>2) then raise exception 'Invalid account transfer' using errcode='23514'; end if;
      if m->>'intent'='account_transfer' and not g.tagged then raise exception 'Choose both accounts' using errcode='23514'; end if;
    end if;
    if m->>'intent'='merchant_refund' and m->>'origin_group_id' is null and (m->>'origin_unknown') is distinct from 'true' then raise exception 'Refund origin required' using errcode='23514'; end if;
    if m->>'intent' in ('expense_reimbursement','principal_received','principal_paid') then
      select * into c from public.obligations where id=(m->>'obligation_id')::uuid and user_id=p_uid and (voided_at is null or g.active=0);
      if not found or (c.origin_group_id is distinct from (m->>'origin_group_id')::uuid) or m->>'intent' <> (case c.type when 'expense_reimbursement' then 'expense_reimbursement' when 'receivable_principal' then 'principal_received' else 'principal_paid' end) then raise exception 'Invalid settlement link' using errcode='23514'; end if;
    end if;
  end loop;
  -- Reimbursement claims reserve only their unpaid portion; all actual
  -- refunds/reimbursements plus reservations must fit the original purchase.
  for c in select distinct (financial->>'origin_group_id')::uuid as origin_group_id from public.entries where user_id=p_uid and voided_at is null and financial->>'intent' in ('merchant_refund','expense_reimbursement')
    union select origin_group_id from public.obligations where user_id=p_uid and type='expense_reimbursement' and voided_at is null
  loop
    if c.origin_group_id is null then continue; end if;
    select count(*),coalesce(sum(-amount_centavos),0) into n,gross from public.entries where user_id=p_uid and group_id=c.origin_group_id and voided_at is null and coalesce(financial->>'intent',case kind when 'expense' then 'purchase' end)='purchase';
    -- Principal disbursement origins are checked through obligations below.
    if not exists(select 1 from public.ledger_groups where user_id=p_uid and origin_group_id=c.origin_group_id and metadata->>'intent' in ('merchant_refund','expense_reimbursement')) and not exists(select 1 from public.obligations where user_id=p_uid and origin_group_id=c.origin_group_id and type='expense_reimbursement') then continue; end if;
    if n=0 then raise exception 'Active purchase origin required' using errcode='23514'; end if;
    select coalesce(sum(amount_centavos),0) into recovered from public.entries where user_id=p_uid and voided_at is null and financial->>'origin_group_id'=c.origin_group_id::text and financial->>'intent' in ('merchant_refund','expense_reimbursement');
    select coalesce(sum(o.amount_centavos-coalesce((select sum(abs(e.amount_centavos)) from public.entries e where e.user_id=p_uid and e.voided_at is null and e.financial->>'obligation_id'=o.id::text),0)),0) into reserved from public.obligations o where o.user_id=p_uid and o.origin_group_id=c.origin_group_id and o.type='expense_reimbursement' and o.voided_at is null;
    if recovered+reserved > gross then raise exception 'Expense recovery cap exceeded' using errcode='23514'; end if;
  end loop;
  for c in select * from public.obligations where user_id=p_uid and voided_at is null loop
    select coalesce(sum(abs(amount_centavos)),0) into total from public.entries where user_id=p_uid and voided_at is null and financial->>'obligation_id'=c.id::text;
    if total>c.amount_centavos then raise exception 'Obligation overpayment' using errcode='23514'; end if;
    if c.type<>'expense_reimbursement' and c.origin_group_id is not null then
      select coalesce(sum(abs(amount_centavos)),0) into total from public.entries where user_id=p_uid and group_id=c.origin_group_id and voided_at is null and financial->>'intent'=case c.type when 'receivable_principal' then 'lend_principal' else 'borrow_principal' end;
      if total<>c.amount_centavos then raise exception 'Invalid principal origin' using errcode='23514'; end if;
    end if;
  end loop;
  if exists(select 1 from public.entries e join public.obligations o on o.user_id=e.user_id and o.origin_group_id=e.group_id
    where e.user_id=p_uid and o.type<>'expense_reimbursement' and o.voided_at is not null and e.voided_at is null)
    then raise exception 'Cannot restore a reversed principal' using errcode='23514'; end if;
  if exists(select 1 from public.entries e join public.ledger_groups successor on successor.user_id=e.user_id and successor.corrects_group_id=e.group_id where e.user_id=p_uid and e.voided_at is null) then raise exception 'Correction predecessor still active' using errcode='23514'; end if;
  if exists(
    with recursive ancestry as (
      select h.id start_id,h.id current_id,h.corrects_group_id parent,h.chain_id declared,array[h.id] path
      from public.ledger_groups h where h.user_id=p_uid and h.metadata is not null
      union all
      select a.start_id,h.id,h.corrects_group_id,a.declared,a.path||h.id
      from ancestry a join public.ledger_groups h on h.user_id=p_uid and h.id=a.parent where not h.id=any(a.path)
    )
    select 1 from public.ledger_groups h where h.user_id=p_uid and h.metadata is not null and not exists(select 1 from ancestry a where a.start_id=h.id and a.parent is null and a.current_id=a.declared)
  ) then raise exception 'Invalid correction ancestry' using errcode='23514'; end if;
  if exists(select 1 from public.entries where user_id=p_uid and voided_at is null group by coalesce(money_type,'untagged') having abs(sum(amount_centavos))>9007199254740991)
    or exists(select 1 from public.entries where user_id=p_uid and voided_at is null having abs(sum(amount_centavos))>9007199254740991 or sum(amount_centavos) filter(where amount_centavos>0)>9007199254740991 or -sum(amount_centavos) filter(where amount_centavos<0)>9007199254740991)
  then raise exception 'Unsafe accumulated account total' using errcode='22003'; end if;
  if exists(select 1 from public.entries where user_id=p_uid group by envelope_id having abs(sum(amount_centavos) filter(where voided_at is null))>9007199254740991) then raise exception 'Unsafe accumulated balance' using errcode='22003'; end if;
end $$;

create or replace function public.apply_financial_operation_before_budget(p_operation jsonb) returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid:=auth.uid(); op_id uuid:=(p_operation->>'id')::uuid; action text:=p_operation->>'action'; at_time timestamptz:=(p_operation->>'recorded_at')::timestamptz;
  prior public.ledger_operations; r record; m jsonb; target uuid; item jsonb; expected numeric; changed numeric; check_data jsonb; group_count integer; link_key text;
begin
  if uid is null then raise exception 'Authentication required' using errcode='28000'; end if;
  if op_id is null or at_time is null or action is null or action not in ('post','correct','void','restore','claim','cancel_claim','reconcile','import') then raise exception 'Invalid operation' using errcode='23514'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text,7107));
  select * into prior from public.ledger_operations where id=op_id;
  if found then
    if prior.user_id<>uid or prior.payload<>p_operation then raise exception 'Operation identity conflict' using errcode='23514'; end if;
    return;
  end if;
  if jsonb_typeof(p_operation->'rows')<>'array' or jsonb_array_length(p_operation->'rows')>10000 then raise exception 'Invalid rows' using errcode='23514'; end if;
  target:=coalesce((p_operation->'predecessor'->0->>'group_id')::uuid,(p_operation->>'target_group_id')::uuid);
  if target is not null and not exists(select 1 from public.entries where user_id=uid and group_id=target) then raise exception 'Unknown owned predecessor' using errcode='23514'; end if;
  if action='correct' then
    if exists(select 1 from public.entries where user_id=uid and group_id=target and financial->>'intent' not in ('purchase','ordinary_income','envelope_transfer','account_transfer')) then raise exception 'Resolve linked movement first' using errcode='23514'; end if;
    if target is null or jsonb_typeof(p_operation->'predecessor')<>'array' or jsonb_array_length(p_operation->'predecessor')<>(select count(*) from public.entries where user_id=uid and group_id=target) then raise exception 'Stale predecessor' using errcode='23514'; end if;
    for r in select * from jsonb_to_recordset(p_operation->'predecessor') as x(id uuid, group_id uuid, kind text,envelope_id uuid,category_id uuid,amount_centavos bigint,note text,occurred_at timestamptz,voided_at timestamptz,void_reason text,money_type text,financial jsonb) loop
      if not exists(select 1 from public.entries e where e.user_id=uid and e.group_id=target and e.voided_at is null and row(e.id,e.group_id,e.kind,e.envelope_id,e.category_id,e.amount_centavos,e.note,e.occurred_at,e.voided_at,e.void_reason,e.money_type,e.financial) is not distinct from row(r.id,r.group_id,r.kind,r.envelope_id,r.category_id,r.amount_centavos,r.note,r.occurred_at,r.voided_at,r.void_reason,r.money_type,r.financial)) then raise exception 'Stale predecessor' using errcode='23514'; end if;
    end loop;
  elsif p_operation ? 'predecessor' then raise exception 'Unexpected predecessor' using errcode='23514'; end if;
  if action in ('void','restore') and (target is null or jsonb_array_length(p_operation->'rows')<>0) then raise exception 'Invalid void/restore' using errcode='23514'; end if;
  if action='void' and p_operation ? 'cancel_obligation_id' then
    update public.obligations o set voided_at=at_time
    where o.user_id=uid and o.id=(p_operation->>'cancel_obligation_id')::uuid
      and o.origin_group_id=target and o.type<>'expense_reimbursement' and o.voided_at is null
      and not exists(select from public.entries e where e.user_id=uid and e.voided_at is null and e.financial->>'obligation_id'=o.id::text);
    if not found then raise exception 'Resolve payments before reversing principal' using errcode='23514'; end if;
  end if;
  check_data:=p_operation->'check';
  if check_data is not null then
    if action<>'reconcile' or check_data->>'account' not in ('online','reallife') or coalesce(length(trim(check_data->>'reason')),0)=0 then raise exception 'Invalid balance check' using errcode='23514'; end if;
    select coalesce(sum(amount_centavos),0) into expected from public.entries where user_id=uid and voided_at is null and money_type=check_data->>'account' and occurred_at<=(check_data->>'as_of')::timestamptz;
    if expected<>(check_data->>'expected_centavos')::numeric or (check_data->>'observed_centavos')::numeric-expected<>(check_data->>'delta_centavos')::numeric then raise exception 'Stale balance preview' using errcode='23514'; end if;
    if (select count(*) from public.entries where user_id=uid)<>jsonb_array_length(check_data->'expected_rows') or exists(select 1 from public.entries e where e.user_id=uid and not exists(select 1 from jsonb_to_recordset(check_data->'expected_rows') as x(id uuid,voided_at timestamptz) where x.id=e.id and x.voided_at is not distinct from e.voided_at)) then raise exception 'Stale balance preview' using errcode='23514'; end if;
    select coalesce(sum((x->>'amount_centavos')::numeric),0) into changed from jsonb_array_elements(p_operation->'rows') x where x->>'money_type'=check_data->>'account';
    if changed<>(check_data->>'delta_centavos')::numeric or (changed=0 and jsonb_array_length(p_operation->'rows')<>0) then raise exception 'Check difference mismatch' using errcode='23514'; end if;
  elsif action='reconcile' then raise exception 'Check preview required' using errcode='23514'; end if;

  insert into public.ledger_operations(id,user_id,payload,recorded_at) values(op_id,uid,p_operation,at_time);
  select count(distinct x->>'group_id') into group_count from jsonb_array_elements(p_operation->'rows') x;
  if action='correct' and group_count<>1 then raise exception 'One replacement required' using errcode='23514'; end if;
  for item in select value from jsonb_array_elements(p_operation->'rows') loop
    m:=nullif(item->'financial','null'::jsonb);
    if not (action='import' and m is null) then
    if m is null or jsonb_typeof(m)<>'object' or (m->'version') is distinct from '1'::jsonb or m->>'intent' is null or m->>'intent' not in ('ordinary_income','purchase','merchant_refund','expense_reimbursement','lend_principal','borrow_principal','principal_received','principal_paid','envelope_transfer','account_transfer','account_reclassification','reconciliation','opening_balance') or m->>'chain_id' is null or m->>'operation_id' is null or m->>'recorded_at' is null or exists(select 1 from jsonb_object_keys(m) k where k not in ('version','intent','operation_id','recorded_at','chain_id','origin_group_id','corrects_group_id','obligation_id','origin_unknown','reserve_return')) then raise exception 'Unknown financial meaning' using errcode='23514'; end if;
    foreach link_key in array array['operation_id','chain_id','origin_group_id','corrects_group_id','obligation_id'] loop
      if m->>link_key is not null then
        if jsonb_typeof(m->link_key)<>'string' then raise exception 'Invalid financial link type' using errcode='23514'; end if;
        m:=jsonb_set(m,array[link_key],to_jsonb(((m->>link_key)::uuid)::text));
      end if;
    end loop;
    if jsonb_typeof(m->'recorded_at')<>'string' then raise exception 'Invalid recorded timestamp type' using errcode='23514'; end if;
    m:=jsonb_set(m,array['recorded_at'],to_jsonb(to_char((m->>'recorded_at')::timestamptz at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
    if m->>'obligation_id' is not null and m->>'intent' not in ('expense_reimbursement','principal_received','principal_paid') or m->>'origin_group_id' is not null and m->>'intent' not in ('merchant_refund','expense_reimbursement','principal_received','principal_paid') then raise exception 'Invalid typed financial link' using errcode='23514'; end if;
    if m ? 'reserve_return' and (m->'reserve_return'<>'true'::jsonb or m->>'intent'<>'merchant_refund' or m->>'origin_group_id' is null) then raise exception 'Invalid replacement' using errcode='23514'; end if;
    if m ? 'origin_unknown' and (m->'origin_unknown'<>'true'::jsonb or m->>'intent'<>'merchant_refund' or m->>'origin_group_id' is not null) then raise exception 'Invalid unknown origin' using errcode='23514'; end if;
    if action<>'import' and ((m->>'operation_id')::uuid<>op_id or (m->>'recorded_at')::timestamptz<>at_time or item->>'voided_at' is not null) then raise exception 'Operation metadata mismatch' using errcode='23514'; end if;
    if action='correct' then
      if (m->>'corrects_group_id')::uuid is distinct from target or (m->>'chain_id')::uuid is distinct from coalesce((select chain_id from public.ledger_groups where id=target and user_id=uid),target) then raise exception 'Invalid correction link' using errcode='23514'; end if;
    elsif action<>'import' and (m->>'chain_id')::uuid is distinct from (item->>'group_id')::uuid then raise exception 'New movement chain mismatch' using errcode='23514';
    elsif action<>'import' and m->>'corrects_group_id' is not null then raise exception 'Correction command required' using errcode='23514'; end if;
    end if;
    if abs((item->>'amount_centavos')::numeric) not between 1 and 99999999999999 then raise exception 'Amount outside supported bounds' using errcode='22003'; end if;
    insert into public.ledger_groups(id,user_id,metadata,origin_group_id,corrects_group_id,chain_id) values((item->>'group_id')::uuid,uid,m,(m->>'origin_group_id')::uuid,(m->>'corrects_group_id')::uuid,(m->>'chain_id')::uuid) on conflict (id,user_id) do nothing;
    if exists(select 1 from public.entries e where e.id=(item->>'id')::uuid) then
      if action<>'import' or not exists(select 1 from public.entries e where e.id=(item->>'id')::uuid and e.user_id=uid and row(e.financial,e.amount_centavos,e.group_id,e.envelope_id,e.category_id,e.kind,e.note,e.occurred_at,e.money_type,e.voided_at,e.void_reason) is not distinct from row(m,(item->>'amount_centavos')::bigint,(item->>'group_id')::uuid,(item->>'envelope_id')::uuid,(item->>'category_id')::uuid,item->>'kind',item->>'note',(item->>'occurred_at')::timestamptz,item->>'money_type',(item->>'voided_at')::timestamptz,item->>'void_reason')) then raise exception 'Entry identity conflict' using errcode='23514'; end if;
    else
      insert into public.entries(id,user_id,group_id,kind,envelope_id,category_id,amount_centavos,note,occurred_at,money_type,financial,voided_at,void_reason) values((item->>'id')::uuid,uid,(item->>'group_id')::uuid,item->>'kind',(item->>'envelope_id')::uuid,(item->>'category_id')::uuid,(item->>'amount_centavos')::bigint,item->>'note',(item->>'occurred_at')::timestamptz,item->>'money_type',m,(item->>'voided_at')::timestamptz,item->>'void_reason');
    end if;
  end loop;
  if action in ('correct','void','restore') then
    update public.entries set voided_at=case when action='restore' then null else at_time end,void_reason=case when action='restore' then null else coalesce(p_operation->>'reason',case when action='correct' then 'Corrected' end) end where user_id=uid and group_id=target;
  end if;
  if p_operation ? 'obligation' then
    item:=p_operation->'obligation';
    insert into public.obligations(id,user_id,type,origin_group_id,amount_centavos,person,due_on,note,recorded_at,voided_at,effective_at) values((item->>'id')::uuid,uid,item->>'type',(item->>'origin_group_id')::uuid,(item->>'amount_centavos')::bigint,item->>'person',(item->>'due_on')::date,item->>'note',(item->>'recorded_at')::timestamptz,(item->>'voided_at')::timestamptz,(item->>'effective_at')::timestamptz);
  end if;
  if action='import' then
    for item in select value from jsonb_array_elements(coalesce(p_operation->'obligations','[]')) loop
      if exists(select 1 from public.obligations where id=(item->>'id')::uuid and user_id=uid) then
        if not exists(select 1 from public.obligations o where o.id=(item->>'id')::uuid and o.user_id=uid and row(o.type,o.origin_group_id,o.amount_centavos,o.person,o.due_on,o.note,o.recorded_at,o.voided_at,o.effective_at) is not distinct from row(item->>'type',(item->>'origin_group_id')::uuid,(item->>'amount_centavos')::bigint,item->>'person',(item->>'due_on')::date,item->>'note',(item->>'recorded_at')::timestamptz,(item->>'voided_at')::timestamptz,(item->>'effective_at')::timestamptz)) then raise exception 'Obligation identity conflict' using errcode='23514'; end if;
      else
        insert into public.obligations(id,user_id,type,origin_group_id,amount_centavos,person,due_on,note,recorded_at,voided_at,effective_at) values((item->>'id')::uuid,uid,item->>'type',(item->>'origin_group_id')::uuid,(item->>'amount_centavos')::bigint,item->>'person',(item->>'due_on')::date,item->>'note',(item->>'recorded_at')::timestamptz,(item->>'voided_at')::timestamptz,(item->>'effective_at')::timestamptz);
      end if;
    end loop;
    for item in select value from jsonb_array_elements(coalesce(p_operation->'audit','[]')) loop
      if exists(select 1 from public.ledger_audit where id=(item->>'id')::uuid) then
        if not exists(select 1 from public.ledger_audit a where a.id=(item->>'id')::uuid and a.user_id=uid and row(a.operation_id,a.group_id,a.action,a.recorded_at,a.details) is not distinct from row((item->>'operation_id')::uuid,(item->>'group_id')::uuid,item->>'action',(item->>'recorded_at')::timestamptz,item->'details')) then raise exception 'Audit identity conflict' using errcode='23514'; end if;
      else
        insert into public.ledger_audit(id,user_id,operation_id,group_id,action,recorded_at,details) values((item->>'id')::uuid,uid,(item->>'operation_id')::uuid,(item->>'group_id')::uuid,item->>'action',(item->>'recorded_at')::timestamptz,item->'details');
      end if;
    end loop;
  elsif p_operation ? 'obligations' or p_operation ? 'audit' then raise exception 'Import command required' using errcode='23514'; end if;
  if action='cancel_claim' then
    if jsonb_array_length(p_operation->'rows')<>0 or not exists(select 1 from public.obligations where user_id=uid and id=(p_operation->>'cancel_obligation_id')::uuid and voided_at is null and (type='expense_reimbursement' or origin_group_id is null)) or exists(select 1 from public.entries where user_id=uid and voided_at is null and financial->>'obligation_id'=p_operation->>'cancel_obligation_id') then raise exception 'Resolve payments before cancellation' using errcode='23514'; end if;
    update public.obligations set voided_at=at_time where user_id=uid and id=(p_operation->>'cancel_obligation_id')::uuid;
  elsif action<>'void' and p_operation ? 'cancel_obligation_id' then raise exception 'Cancellation command required' using errcode='23514'; end if;
  perform public.validate_financial_ledger(uid);
  insert into public.ledger_audit(id,user_id,operation_id,group_id,action,recorded_at,details) values(op_id,uid,op_id,coalesce((p_operation->'rows'->0->>'group_id')::uuid,target,(p_operation->'obligation'->>'origin_group_id')::uuid),action,at_time,coalesce(check_data-'expected_rows',jsonb_build_object('reason',p_operation->>'reason')));
end $$;

create or replace function public.goal_projection(p_uid uuid, p_env uuid, p_now timestamptz default now())
returns table(goal_id text, definition jsonb, reserved numeric, future numeric, spent numeric, released numeric, funded numeric, remaining_target numeric, shortfall numeric)
language plpgsql stable set search_path = '' as $$
declare refund record; g jsonb; e jsonb; a jsonb; n numeric; source numeric; current_month text:=to_char(p_now at time zone 'Asia/Manila','YYYY-MM'); allocation_month text;
begin
  for g in select h from public.goal_heads(p_uid) h where h->>'type'='goal' and h->>'envelope_id'=p_env::text loop
    goal_id:=g->>'goal_id'; definition:=g; funded:=0; future:=0; spent:=0; released:=0;
    for e in select h from public.goal_heads(p_uid) h where h->>'envelope_id'=p_env::text loop
      if e->>'type'='capture' then
        select x into a from jsonb_array_elements(e->'allocations') x where x->>'goal_id'=g->>'goal_id';
        if a is null then continue; end if;
        select greatest(0,coalesce(sum(amount_centavos::numeric),0)) into source from public.entries r where r.user_id=p_uid and r.envelope_id=p_env and r.voided_at is null and r.occurred_at<=p_now and coalesce(r.financial->>'chain_id',r.group_id::text)=e->>'receipt_chain_id';
        n:=trunc((a->>'amount_centavos')::numeric*least(source,(e->>'source_centavos')::numeric)/(e->>'source_centavos')::numeric);
        allocation_month:=public.goal_income_month(p_uid,e->>'receipt_chain_id',coalesce((select to_char(min(r.occurred_at) at time zone 'Asia/Manila','YYYY-MM') from public.entries r where r.user_id=p_uid and r.envelope_id=p_env and r.voided_at is null and coalesce(r.financial->>'chain_id',r.group_id::text)=e->>'receipt_chain_id'),e->>'month'));
        if allocation_month>current_month then future:=future+n; else funded:=funded+n; end if;
      elsif e->>'goal_id'=g->>'goal_id' then
        if e->>'type' in ('reserve','occurrence') then
          if e->>'month'>current_month then future:=future+(e->>'amount_centavos')::numeric; else funded:=funded+(e->>'amount_centavos')::numeric; end if;
        elsif e->>'type'='release' then released:=released+(e->>'amount_centavos')::numeric;
        elsif e->>'type'='purchase' then
          select greatest(0,-coalesce(sum(amount_centavos::numeric),0)) into n from public.entries r where r.user_id=p_uid and r.envelope_id=p_env and r.voided_at is null and r.occurred_at<=p_now and coalesce(r.financial->>'chain_id',r.group_id::text)=e->>'purchase_chain_id';
          spent:=spent+n;
          for refund in select r.* from public.entries r where r.user_id=p_uid and r.voided_at is null and r.occurred_at<=p_now
            and r.financial->>'intent'='merchant_refund' and exists(
              select from public.entries o where o.user_id=p_uid and o.group_id::text=r.financial->>'origin_group_id'
              and o.voided_at is null and o.occurred_at<=p_now and o.envelope_id=p_env
              and coalesce(o.financial->>'chain_id',o.group_id::text)=e->>'purchase_chain_id')
          loop
            spent:=spent-refund.amount_centavos;
            if refund.envelope_id<>p_env or refund.financial->>'reserve_return' is distinct from 'true' then
              released:=released+refund.amount_centavos;
            end if;
          end loop;
        end if;
      end if;
    end loop;
    reserved:=greatest(0,funded-released-spent); shortfall:=greatest(0,released+spent-funded);
    remaining_target:=case when g->>'mode'='ongoing' then 9007199254740991 else greatest(0,(g->>'target_centavos')::numeric-reserved-future-spent) end;
    if g->>'state' in ('closed','archived') then reserved:=0; future:=0; end if;
    if greatest(funded,future,spent,released,reserved,shortfall)>9007199254740991 then raise exception 'Goal accumulation too large' using errcode='23514'; end if;
    return next;
  end loop;
end $$;

create or replace function public.apply_financial_operation(p_operation jsonb) returns void language plpgsql security definer set search_path='' as $$
declare uid uuid:=auth.uid(); r jsonb; env uuid; at_time timestamptz:=(p_operation->>'recorded_at')::timestamptz;
begin
  perform public.require_ledger_generation();
  if exists(select from public.ledger_operations where user_id=uid and id=(p_operation->>'id')::uuid) then
    perform public.apply_financial_operation_before_generation(p_operation);
    return;
  end if;
  if p_operation->>'action' in ('post','correct') and exists(
    select from jsonb_array_elements(p_operation->'rows') x where (x->>'occurred_at')::timestamptz>at_time)
    then raise exception 'Future actuals require a plan' using errcode='23514'; end if;
  perform public.apply_financial_operation_before_generation(p_operation);
  if p_operation->>'action'='post' then
    for r in select value from jsonb_array_elements(p_operation->'rows') where value->'financial' ? 'reserve_return' loop
      env:=(r->>'envelope_id')::uuid;
      if public.schedule_free_raw(uid,env,at_time)<0 or not exists(
        select from public.entries o, public.goal_heads(uid) purchase, public.goal_heads(uid) goal
        where o.user_id=uid and o.group_id::text=r->'financial'->>'origin_group_id' and o.envelope_id=env
          and purchase->>'type'='purchase' and purchase->>'purchase_chain_id'=coalesce(o.financial->>'chain_id',o.group_id::text)
          and goal->>'type'='goal' and goal->>'state'='active' and goal->>'goal_id'=purchase->>'goal_id')
        then raise exception 'Return cannot fund this goal' using errcode='23514'; end if;
    end loop;
  end if;
end $$;

-- A local insert is not an acknowledgement. Advance only over the contiguous
-- prefix of accepted deterministic groups. An intentional void counts as posted.
create function public.guard_recurring_cursor() returns trigger language plpgsql security definer set search_path='' as $$
declare due date:=old.next_run_on; gid uuid;
begin
  if old.paused_at is not null or new.day_of_month<>old.day_of_month or new.next_run_on=due then return new; end if;
  if new.next_run_on<due then raise exception 'Stale recurring cursor' using errcode='PT409'; end if;
  for i in 1..120 loop
    gid:=extensions.uuid_generate_v5('5f0be0b2-f0aa-4dcf-9f39-4f4a30e5f524'::uuid,old.id::text||':'||to_char(due,'YYYY-MM-DD')||':group');
    if not exists(select from public.entries where user_id=old.user_id and group_id=gid) then
      raise exception 'Waiting for accepted recurring posting' using errcode='PT409';
    end if;
    due:=public.schedule_due(to_char(due+interval '1 month','YYYY-MM')||'-01',old.day_of_month)::date;
    if due=new.next_run_on then return new; end if;
  end loop;
  raise exception 'Invalid recurring cursor' using errcode='PT409';
end $$;
revoke all on function public.guard_recurring_cursor() from public,anon,authenticated;
create trigger guard_recurring_cursor before update of next_run_on on public.recurring_templates
  for each row execute function public.guard_recurring_cursor();

create function public.correction_capabilities() returns integer language sql stable set search_path='' as $$select 1$$;
revoke all on function public.correction_capabilities() from public,anon;
grant execute on function public.correction_capabilities() to authenticated;
