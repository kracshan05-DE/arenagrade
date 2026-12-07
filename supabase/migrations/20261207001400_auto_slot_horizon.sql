-- ArenaGrade 1400: slots are generated automatically (7 December 2026)
--
-- Every night at 02:00 Sri Lanka time the database itself makes sure each
-- active court has slots for the next 60 days. No website, no HTTP call and
-- no secret is involved: it runs inside Supabase with pg_cron.
--
-- Rules
--   * Only extends FORWARD from a court's last slot date. Gaps an admin left
--     on purpose (a deleted closure day) are never refilled.
--   * Uses the same generator as Admin > Slots (prices, opening hours, half
--     courts before the cut-off, full-court-only days, overlap guard).
--   * Applies active recurring bookings (academy sessions) to the new dates
--     in the same transaction, so a recurring session is never bookable on a
--     newly opened date, not even for a moment.
--   * Never touches existing slots, bookings, holds or blocks.
--   * A court that fails (for example a missing price) is skipped and logged
--     as an incident for the 11 PM email; the other courts still run.
--
-- To change the number of days: select cron.alter_job(...) or re-run
-- cron.schedule below with another number. To stop it:
--   select cron.unschedule('arenagrade-extend-slots');
-- Safe to re-run. Depends on 0100-1300.

-- ---------------------------------------------------------------------------
-- 1. Recurring bookings for a date range (shared by the admin button and the
--    nightly job). Same rules as migration 1300.
-- ---------------------------------------------------------------------------
create or replace function public._apply_recurring_booking(p_recurring_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.recurring_bookings%rowtype;
  v_date date;
  v_period tsrange;
  v_rows integer;
  v_created integer := 0;
  v_converted integer := 0;
  v_already integer := 0;
  v_conflicts jsonb := '[]'::jsonb;
begin
  select * into r from public.recurring_bookings rb where rb.id = p_recurring_id;
  if not found then
    raise exception 'recurring_not_found' using errcode = 'P0002';
  end if;
  if r.date_to < r.date_from or r.day_of_week not between 0 and 6 or r.end_time = r.start_time
     or r.court_type::text not in ('full_court', 'half_a', 'half_b') then
    raise exception 'recurring_invalid' using errcode = 'P0001';
  end if;

  for v_date in
    select d::date from generate_series(greatest(r.date_from, p_from), least(r.date_to, p_to), interval '1 day') d
    where extract(dow from d) = r.day_of_week
  loop
    perform public._lock_slot_neighbourhood(r.court_id, v_date, r.start_time, r.end_time, r.court_type::text);

    if public._slot_has_conflict(null, r.court_id, v_date, r.start_time, r.end_time, r.court_type::text, array['locked', 'booked']) then
      v_conflicts := v_conflicts || to_jsonb(v_date::text);
      continue;
    end if;

    v_period := public.slot_period(v_date, r.start_time, r.end_time);

    select count(*) into v_rows
    from public.slots s
    where s.court_id = r.court_id and s.court_type::text = r.court_type::text
      and s.slot_date between v_date - 1 and v_date + 1
      and public.slot_period(s.slot_date, s.start_time, s.end_time) && v_period;

    if v_rows = 0 then
      insert into public.slots (court_id, slot_date, start_time, end_time, court_type, status, price_lkr, internal_reason, version)
      values (r.court_id, v_date, r.start_time, r.end_time, r.court_type, 'blocked', coalesce(r.price_lkr, 0), r.company_name, 0)
      on conflict do nothing;
      get diagnostics v_rows = row_count;
      v_created := v_created + v_rows;
    else
      select count(*) into v_rows
      from public.slots s
      where s.court_id = r.court_id and s.court_type::text = r.court_type::text
        and s.slot_date between v_date - 1 and v_date + 1
        and public.slot_period(s.slot_date, s.start_time, s.end_time) && v_period
        and s.status::text = 'blocked';
      v_already := v_already + v_rows;

      update public.slots s
      set status = 'blocked', internal_reason = r.company_name, version = s.version + 1
      where s.court_id = r.court_id and s.court_type::text = r.court_type::text
        and s.slot_date between v_date - 1 and v_date + 1
        and public.slot_period(s.slot_date, s.start_time, s.end_time) && v_period
        and s.status::text = 'available';
      get diagnostics v_rows = row_count;
      v_converted := v_converted + v_rows;
    end if;
  end loop;

  return jsonb_build_object('created', v_created, 'converted', v_converted, 'already_blocked', v_already, 'conflict_dates', v_conflicts);
end $$;
revoke all on function public._apply_recurring_booking(uuid, date, date) from public, anon, authenticated, service_role;

-- The admin button: unchanged behaviour (today to the end of the series).
-- Errors: forbidden, recurring_not_found, recurring_invalid, recurring_range_too_long
create or replace function public.admin_generate_recurring_slots(p_recurring_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  r public.recurring_bookings%rowtype;
  v_result jsonb;
begin
  if not public.is_super_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  select * into r from public.recurring_bookings rb where rb.id = p_recurring_id;
  if not found then
    raise exception 'recurring_not_found' using errcode = 'P0002';
  end if;
  if (r.date_to - r.date_from) > 400 then
    raise exception 'recurring_range_too_long' using errcode = 'P0001';
  end if;

  v_result := public._apply_recurring_booking(p_recurring_id, (public.colombo_now())::date, r.date_to);
  perform public.write_audit(v_uid, 'admin', 'recurring.generate', 'recurring_booking', r.id::text, v_result);
  return v_result;
end $$;
revoke all on function public.admin_generate_recurring_slots(uuid) from public, anon;
grant execute on function public.admin_generate_recurring_slots(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. Keep every active court's slots open p_days ahead.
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
  rb record;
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
      -- One court at a time, all or nothing: new slots and their recurring
      -- blocks are committed together.
      v_gen := public._generate_court_slots(c.id, v_from, v_to);
      v_rec := '[]'::jsonb;
      for rb in
        select x.id from public.recurring_bookings x
        where x.court_id = c.id and x.date_to >= v_from and x.date_from <= v_to
      loop
        v_rec := v_rec || public._apply_recurring_booking(rb.id, v_from, v_to);
      end loop;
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
-- 3. Schedule it: 20:30 UTC = 02:00 Asia/Colombo, every night.
--    (Skipped where pg_cron is not installed, e.g. local test databases.)
-- ---------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'arenagrade-extend-slots';
    perform cron.schedule('arenagrade-extend-slots', '30 20 * * *', 'select public.extend_slot_horizon(60)');
  else
    raise notice 'pg_cron is not installed: schedule arenagrade-extend-slots manually.';
  end if;
end $$;
