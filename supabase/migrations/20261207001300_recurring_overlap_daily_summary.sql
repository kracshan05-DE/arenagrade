-- ArenaGrade 1300 (QA audit, 7 December 2026)
--
--   1. Recurring bookings block EVERY slot of their court type that overlaps
--      the recurring period. Before, only the slot starting exactly at the
--      recurring start time was blocked: on the 1-hour grid (migration 1200)
--      a 2-hour academy session 17:00-19:00 blocked 17:00-18:00 and left
--      18:00-19:00 bookable by customers.
--   2. report_day_schedule(): read-only figures for the 11 PM daily summary
--      email (court time played on the day, booked hours, revenue, per court,
--      cancellations, tomorrow, slot horizon). Service role only.
--
-- Safe to re-run. Changes no data by itself. Depends on 0100-1200.

-- ---------------------------------------------------------------------------
-- 1. Recurring bookings
-- Errors: forbidden, recurring_not_found, recurring_invalid, recurring_range_too_long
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
  v_date date;
  v_period tsrange;
  v_rows integer;
  v_created integer := 0;
  v_converted integer := 0;
  v_already integer := 0;
  v_conflicts jsonb := '[]'::jsonb;
begin
  if not public.is_super_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  select * into r from public.recurring_bookings rb where rb.id = p_recurring_id;
  if not found then
    raise exception 'recurring_not_found' using errcode = 'P0002';
  end if;
  if r.date_to < r.date_from or r.day_of_week not between 0 and 6 or r.end_time = r.start_time
     or r.court_type::text not in ('full_court', 'half_a', 'half_b') then
    raise exception 'recurring_invalid' using errcode = 'P0001';
  end if;
  if (r.date_to - r.date_from) > 400 then
    raise exception 'recurring_range_too_long' using errcode = 'P0001';
  end if;

  for v_date in
    select d::date from generate_series(greatest(r.date_from, v_today), r.date_to, interval '1 day') d
    where extract(dow from d) = r.day_of_week
  loop
    perform public._lock_slot_neighbourhood(r.court_id, v_date, r.start_time, r.end_time, r.court_type::text);

    if public._slot_has_conflict(null, r.court_id, v_date, r.start_time, r.end_time, r.court_type::text, array['locked', 'booked']) then
      v_conflicts := v_conflicts || to_jsonb(v_date::text);
      continue;
    end if;

    v_period := public.slot_period(v_date, r.start_time, r.end_time);

    -- Every slot of this court type that overlaps the period (any grid).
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

      -- Only 'available' rows remain: locked/booked were caught above.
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

  perform public.write_audit(v_uid, 'admin', 'recurring.generate', 'recurring_booking', r.id::text,
    jsonb_build_object('created', v_created, 'converted', v_converted, 'already_blocked', v_already, 'conflict_dates', v_conflicts));

  return jsonb_build_object('created', v_created, 'converted', v_converted, 'already_blocked', v_already, 'conflict_dates', v_conflicts);
end $$;
revoke all on function public.admin_generate_recurring_slots(uuid) from public, anon;
grant execute on function public.admin_generate_recurring_slots(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. Daily summary figures for one Colombo day.
--    "Played" = real bookings whose court time is on p_day. Bookings paid
--    through the PayHere sandbox or the test simulator are left out.
--    Cancellations "today" use the same 23:00-to-23:00 window as the rest of
--    the report, so a cancellation after 23:00 is counted in the next report.
-- ---------------------------------------------------------------------------
create or replace function public.report_day_schedule(p_day date)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with
  -- One row per booked hour, for bookings that are not test bookings.
  hrs as (
    select b.id as booking_id, b.status::text as status, b.total_lkr, b.court_id, b.cancelled_at,
           s.slot_date, s.start_time, s.end_time, s.court_type::text as court_type,
           public.slot_hours(s.start_time, s.end_time) as hours
    from public.bookings b
    join public.slots s on s.id in (
      select bs.slot_id from public.booking_slots bs where bs.booking_id = b.id
      union select b.slot_id)
    where not exists (select 1 from public.payment_attempts a where a.booking_id = b.id and a.environment <> 'live')
  ),
  bk as (
    select booking_id, min(status) as status, min(total_lkr) as total_lkr, min(court_id::text)::uuid as court_id,
           min(slot_date) as slot_date, min(start_time) as start_time, max(end_time) as end_time,
           min(court_type) as court_type, sum(hours) as hours, min(cancelled_at) as cancelled_at
    from hrs group by booking_id
  ),
  played as (select * from bk where slot_date = p_day and status in ('confirmed', 'cancellation_requested')),
  bookable as (
    -- Full-court hours offered that day (the capacity a booking can use).
    select s.court_id, sum(public.slot_hours(s.start_time, s.end_time)) as hours
    from public.slots s where s.slot_date = p_day and s.court_type::text = 'full_court' group by s.court_id
  ),
  -- Report window: [p_day - 1 23:00, p_day 23:00) Asia/Colombo (see lib/server/reportPeriod.ts).
  colombo as (select ((p_day - 1)::timestamp + time '23:00') at time zone 'Asia/Colombo' as d0,
                     (p_day::timestamp + time '23:00') at time zone 'Asia/Colombo' as d1)
  select jsonb_build_object(
    'day', p_day,
    'played', jsonb_build_object(
      'bookings', (select count(*) from played),
      'hours', (select coalesce(sum(hours), 0) from played),
      'revenue_lkr', (select coalesce(sum(total_lkr), 0) from played),
      'full_court_bookings', (select count(*) from played where court_type = 'full_court'),
      'half_court_bookings', (select count(*) from played where court_type in ('half_a', 'half_b'))
    ),
    'by_court', coalesce((
      select jsonb_agg(jsonb_build_object(
        'court', c.name,
        'bookings', (select count(*) from played p where p.court_id = c.id),
        'hours', (select coalesce(sum(p.hours), 0) from played p where p.court_id = c.id),
        'revenue_lkr', (select coalesce(sum(p.total_lkr), 0) from played p where p.court_id = c.id),
        -- Half-court hours count as half of the court.
        'used_hours', (select coalesce(sum(case when p.court_type = 'full_court' then p.hours else p.hours / 2 end), 0) from played p where p.court_id = c.id),
        'bookable_hours', coalesce((select bo.hours from bookable bo where bo.court_id = c.id), 0)
      ) order by c.name)
      from public.courts c where c.is_active), '[]'::jsonb),
    'schedule', coalesce((
      select jsonb_agg(jsonb_build_object(
        'start', to_char(p.start_time, 'HH24:MI'), 'end', to_char(p.end_time, 'HH24:MI'),
        'court', c.name, 'court_type', p.court_type, 'status', p.status,
        'customer', coalesce(nullif(trim(pr.full_name), ''), 'Customer'), 'amount_lkr', p.total_lkr
      ) order by p.start_time, c.name)
      from played p join public.courts c on c.id = p.court_id
      join public.bookings b on b.id = p.booking_id
      left join public.profiles pr on pr.id = b.user_id), '[]'::jsonb),
    'cancelled', jsonb_build_object(
      'for_this_day', (select count(*) from bk where slot_date = p_day and status = 'cancelled'),
      'cancelled_today', (select count(*) from bk, colombo where bk.cancelled_at >= colombo.d0 and bk.cancelled_at < colombo.d1),
      'cancelled_value_lkr', (select coalesce(sum(bk.total_lkr), 0) from bk, colombo
                         where bk.cancelled_at >= colombo.d0 and bk.cancelled_at < colombo.d1)
    ),
    'tomorrow', jsonb_build_object(
      'bookings', (select count(*) from bk where slot_date = p_day + 1 and status in ('confirmed', 'cancellation_requested')),
      'first_start', (select to_char(min(start_time), 'HH24:MI') from bk where slot_date = p_day + 1 and status in ('confirmed', 'cancellation_requested'))
    ),
    'slot_horizon', coalesce((
      select jsonb_agg(jsonb_build_object('court', c.name,
        'last_slot_date', (select max(s.slot_date) from public.slots s where s.court_id = c.id),
        'days_left', (select max(s.slot_date) - p_day from public.slots s where s.court_id = c.id)) order by c.name)
      from public.courts c where c.is_active), '[]'::jsonb)
  )
$$;
revoke all on function public.report_day_schedule(date) from public, anon, authenticated;
grant execute on function public.report_day_schedule(date) to service_role;
