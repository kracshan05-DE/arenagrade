-- ArenaGrade 1500 (28 December 2026)
--
--   1. Recurring bookings can run with no end date (stored as 2099-12-31).
--      "Generate" blocks the slots that exist now; the nightly slot job blocks
--      each new day as it is created. The 400-day limit is gone.
--   2. Fix (migration 1400): the nightly slot job ignored the Active switch,
--      so a paused recurring booking still blocked newly created days.
--      Admin > Slots "Generate" and "Rebuild" now also apply active recurring
--      bookings to the slots they create (before, only the nightly job did).
--   3. Arena rules: payment_attempts records when the customer agreed to the
--      rules and which version (rules_accepted_at, rules_version).
--   4. admin_resolve_incidents(): mark incidents resolved from Admin > Incidents.
--
-- Safe to re-run. Changes no existing data. Depends on 0100-1400.

-- ---------------------------------------------------------------------------
-- 1. Recurring: apply from today (or the start date) up to the court's last
--    generated slot date. Later days are handled by extend_slot_horizon().
-- Errors: forbidden, recurring_not_found, recurring_invalid
-- ---------------------------------------------------------------------------
create or replace function public.admin_generate_recurring_slots(p_recurring_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  r public.recurring_bookings%rowtype;
  v_today date := (public.colombo_now())::date;
  v_last date;
  v_result jsonb;
begin
  if not public.is_super_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  select * into r from public.recurring_bookings rb where rb.id = p_recurring_id;
  if not found then
    raise exception 'recurring_not_found' using errcode = 'P0002';
  end if;

  select max(s.slot_date) into v_last from public.slots s where s.court_id = r.court_id;
  if v_last is null or v_last < greatest(r.date_from, v_today) then
    v_result := jsonb_build_object('created', 0, 'converted', 0, 'already_blocked', 0, 'conflict_dates', '[]'::jsonb);
  else
    v_result := public._apply_recurring_booking(p_recurring_id, greatest(r.date_from, v_today), least(r.date_to, v_last));
  end if;
  v_result := v_result || jsonb_build_object('applied_until', least(r.date_to, v_last));

  perform public.write_audit(v_uid, 'admin', 'recurring.generate', 'recurring_booking', r.id::text, v_result);
  return v_result;
end $$;
revoke all on function public.admin_generate_recurring_slots(uuid) from public, anon;
grant execute on function public.admin_generate_recurring_slots(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 1b. Apply every ACTIVE recurring booking of a court to a date range. Used
--     whenever slots are created (nightly job, Admin > Slots generate and
--     rebuild), so new days never open up a recurring session.
-- ---------------------------------------------------------------------------
create or replace function public._apply_recurring_for_court(p_court_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  rb record;
  v_out jsonb := '[]'::jsonb;
begin
  for rb in
    select x.id, x.company_name from public.recurring_bookings x
    where x.court_id = p_court_id and coalesce(x.is_active, true)
      and x.date_to >= p_from and x.date_from <= p_to
    order by x.company_name, x.day_of_week, x.start_time
  loop
    v_out := v_out || jsonb_build_object('name', rb.company_name) || public._apply_recurring_booking(rb.id, p_from, p_to);
  end loop;
  return v_out;
end $$;
revoke all on function public._apply_recurring_for_court(uuid, date, date) from public, anon, authenticated, service_role;

create or replace function public.admin_generate_court_slots(p_court_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_r jsonb;
begin
  if not public.is_super_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_from < (public.colombo_now())::date then
    raise exception 'invalid_date_range' using errcode = '22023';
  end if;
  v_r := public._generate_court_slots(p_court_id, p_from, p_to);
  v_r := v_r || jsonb_build_object('recurring', public._apply_recurring_for_court(p_court_id, p_from, p_to));
  perform public.write_audit(auth.uid(), 'admin', 'slots.generate', 'court', p_court_id::text, v_r);
  return v_r;
end $$;
revoke all on function public.admin_generate_court_slots(uuid, date, date) from public, anon;
grant execute on function public.admin_generate_court_slots(uuid, date, date) to authenticated;

create or replace function public.admin_rebuild_court_slots(p_court_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_removed integer;
  v_kept integer;
  v_gen jsonb;
  v_rec jsonb;
begin
  if not public.is_super_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not exists (select 1 from public.courts x where x.id = p_court_id) then
    raise exception 'court_not_found' using errcode = 'P0002';
  end if;
  if p_from is null or p_to is null or p_to < p_from or (p_to - p_from) > 120 then
    raise exception 'invalid_date_range' using errcode = '22023';
  end if;
  if p_from < (public.colombo_now())::date then
    raise exception 'date_in_past' using errcode = '22023';
  end if;

  delete from public.slots s
  where s.court_id = p_court_id
    and s.slot_date between p_from and p_to
    and s.status::text = 'available'
    and not exists (select 1 from public.bookings b where b.slot_id = s.id)
    and not exists (select 1 from public.booking_slots bs where bs.slot_id = s.id)
    and not exists (select 1 from public.payment_attempts a where a.slot_id = s.id or s.id = any(a.slot_ids));
  get diagnostics v_removed = row_count;

  v_gen := public._generate_court_slots(p_court_id, p_from, p_to);
  v_rec := public._apply_recurring_for_court(p_court_id, p_from, p_to);

  select count(*) into v_kept
  from public.slots s
  where s.court_id = p_court_id and s.slot_date between p_from and p_to and s.status::text <> 'available';

  perform public.write_audit(auth.uid(), 'admin', 'slots.rebuild', 'court', p_court_id::text,
    jsonb_build_object('from', p_from, 'to', p_to, 'removed', v_removed, 'created', v_gen -> 'created',
                       'skipped_overlap', v_gen -> 'skipped_overlap', 'kept_booked_held_blocked', v_kept, 'recurring', v_rec));

  return jsonb_build_object('removed', v_removed, 'created', v_gen -> 'created',
    'skipped_overlap', v_gen -> 'skipped_overlap', 'kept_booked_held_blocked', v_kept, 'recurring', v_rec);
end $$;
revoke all on function public.admin_rebuild_court_slots(uuid, date, date) from public, anon;
grant execute on function public.admin_rebuild_court_slots(uuid, date, date) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. Nightly slot job: only ACTIVE recurring bookings block new days.
-- ---------------------------------------------------------------------------
create or replace function public.extend_slot_horizon(p_days integer default 60)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_today date := (public.colombo_now())::date;
  v_to date;
  c record;
  v_from date;
  v_gen jsonb;
  v_rec jsonb;
  v_out jsonb := '[]'::jsonb;
begin
  if p_days is null or p_days < 1 or p_days > 120 then
    raise exception 'invalid_days' using errcode = '22023';
  end if;
  v_to := v_today + p_days;

  for c in select x.id, x.name from public.courts x where x.is_active order by x.name loop
    select greatest(v_today, coalesce(max(s.slot_date) + 1, v_today)) into v_from
    from public.slots s where s.court_id = c.id;

    if v_from > v_to then
      v_out := v_out || jsonb_build_object('court', c.name, 'status', 'up_to_date', 'until', v_from - 1);
      continue;
    end if;

    begin
      v_gen := public._generate_court_slots(c.id, v_from, v_to);
      v_rec := public._apply_recurring_for_court(c.id, v_from, v_to);
      v_out := v_out || jsonb_build_object('court', c.name, 'status', 'extended', 'from', v_from, 'to', v_to,
        'created', v_gen->'created', 'skipped_overlap', v_gen->'skipped_overlap', 'recurring', v_rec);
    exception when others then
      perform public.record_app_event('error', 'scheduled_job', 'slot_extension_failed', c.id::text,
        jsonb_build_object('court', c.name, 'from', v_from, 'to', v_to, 'error', sqlerrm), true);
      v_out := v_out || jsonb_build_object('court', c.name, 'status', 'failed', 'error', sqlerrm);
    end;
  end loop;

  perform public.write_audit(null, 'system', 'slots.auto_extend', 'courts', null,
    jsonb_build_object('days', p_days, 'until', v_to, 'courts', v_out));
  return jsonb_build_object('until', v_to, 'courts', v_out);
end $$;
revoke all on function public.extend_slot_horizon(integer) from public, anon, authenticated;
grant execute on function public.extend_slot_horizon(integer) to service_role;

-- ---------------------------------------------------------------------------
-- 3. Arena rules acceptance, recorded on the payment attempt.
-- ---------------------------------------------------------------------------
alter table public.payment_attempts add column if not exists rules_accepted_at timestamptz;
alter table public.payment_attempts add column if not exists rules_version text;

create or replace function public.payment_accept_rules(p_order_id text, p_user_id uuid, p_version text)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.payment_attempts
  set rules_accepted_at = coalesce(rules_accepted_at, now()), rules_version = coalesce(rules_version, left(p_version, 40))
  where order_id = p_order_id and user_id = p_user_id;
$$;
revoke all on function public.payment_accept_rules(text, uuid, text) from public, anon, authenticated;
grant execute on function public.payment_accept_rules(text, uuid, text) to service_role;

-- ---------------------------------------------------------------------------
-- 4. Resolve incidents (Admin > Incidents). Returns how many were resolved.
-- ---------------------------------------------------------------------------
create or replace function public.admin_resolve_incidents(p_ids bigint[])
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_n integer;
begin
  if not public.is_super_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  update public.app_events
  set resolved_at = now(), resolved_by = auth.uid()
  where id = any(p_ids) and resolved_at is null;
  get diagnostics v_n = row_count;
  perform public.write_audit(auth.uid(), 'admin', 'incidents.resolve', 'app_events', null,
    jsonb_build_object('count', v_n, 'ids', to_jsonb(p_ids)));
  return v_n;
end $$;
revoke all on function public.admin_resolve_incidents(bigint[]) from public, anon;
grant execute on function public.admin_resolve_incidents(bigint[]) to authenticated;
