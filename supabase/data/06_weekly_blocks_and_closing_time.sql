-- ArenaGrade: weekly blocked times from 1 Jan 2027, and St. Mary's closes at 10 PM.
-- (Schedule sent by Praneeth, 28 Dec 2026.)
--
-- Run ONCE in Supabase > SQL Editor, AFTER migration 1500. Safe to re-run:
-- existing entries are not duplicated and nothing already blocked changes.
--
-- What it does
--   1. St. Mary's opening hours: 7 AM - 10 PM (was 11 PM). Removes the FREE
--      10-11 PM slots from today on. A 10 PM slot with any booking, hold or
--      payment is kept and listed in the result, so you can deal with it.
--   2. Adds the weekly blocks below (no end date) and blocks every matching
--      slot that exists now (from 1 Jan 2027). The nightly slot job blocks
--      each new day after that.
--   3. Shows one result row per weekly block. "clash_dates" lists any date
--      skipped because a customer booking or hold is already there.
--
-- Courts are matched by id AND name, so this cannot touch another court.

create temp table if not exists _ag_result (
  step text, name text, court text, day text, time_range text,
  created int, converted int, already_blocked int, clash_dates jsonb
) on commit preserve rows;
truncate _ag_result;

do $$
declare
  v_sm uuid := '8c39b8ff-8ae5-4c14-89f7-d74af6b05be7';   -- St. Mary's Basketball Arena by ArenaGrade
  v_solo uuid := '4bf89292-9b99-4032-af1e-8e0eb64ec2ce'; -- The Solo Court
  v_today date := (public.colombo_now())::date;
  v_from date := date '2027-01-01';
  v_no_end date := date '2099-12-31';
  v_last date;
  v_removed int;
  v_id uuid;
  v_res jsonb;
  e record;
  v_days text[] := array['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
begin
  if not exists (select 1 from public.courts where id = v_sm and name ilike 'St. Mary%')
     or not exists (select 1 from public.courts where id = v_solo and name ilike '%Solo%') then
    raise exception 'Court ids do not match the expected courts. Nothing was changed.';
  end if;

  -- 1. St. Mary's closes at 10 PM.
  update public.courts set operating_end = '22:00:00' where id = v_sm;
  delete from public.slots s
  where s.court_id = v_sm and s.slot_date >= v_today and s.start_time >= '22:00:00'
    and s.status::text = 'available'
    and not exists (select 1 from public.bookings b where b.slot_id = s.id)
    and not exists (select 1 from public.booking_slots bs where bs.slot_id = s.id)
    and not exists (select 1 from public.payment_attempts a where a.slot_id = s.id or s.id = any(a.slot_ids));
  get diagnostics v_removed = row_count;
  insert into _ag_result (step, name, court, day, time_range, created)
  values ('closing time', 'St. Mary''s closes 10 PM', 'St. Mary''s', 'every day', 'free 10-11 PM slots removed', v_removed);
  insert into _ag_result (step, name, court, day, time_range)
  select 'CHECK: 10 PM slot kept', s.status::text, 'St. Mary''s', s.slot_date::text, to_char(s.start_time, 'HH24:MI')
  from public.slots s where s.court_id = v_sm and s.slot_date >= v_today and s.start_time >= '22:00:00';

  -- 2. Weekly blocks (day: 0 = Sunday ... 6 = Saturday). All full court.
  for e in
    select * from (values
      ('IIMPACT Academy', v_sm,   1, time '16:00', time '19:00'),
      ('IIMPACT Academy', v_solo, 1, time '17:00', time '19:00'),
      ('IIMPACT Academy', v_sm,   2, time '16:00', time '17:00'),
      ('IIMPACT Academy', v_sm,   3, time '18:00', time '20:00'),
      ('IIMPACT Academy', v_solo, 3, time '17:00', time '19:00'),
      ('IIMPACT Academy', v_sm,   4, time '16:00', time '17:00'),
      ('IIMPACT Academy', v_sm,   5, time '16:00', time '21:00'),
      ('IIMPACT Academy', v_solo, 5, time '17:00', time '19:00'),
      ('WSO2',            v_sm,   2, time '17:00', time '20:00'),
      ('WSO2',            v_sm,   4, time '17:00', time '20:00'),
      ('Serpents',        v_sm,   0, time '16:00', time '18:00'),
      ('Panthers',        v_sm,   0, time '18:00', time '19:00'),
      ('Bathiya',         v_sm,   0, time '11:00', time '13:00'),
      ('Gratien',         v_sm,   6, time '18:00', time '20:00')
    ) as t(company, court_id, dow, start_t, end_t)
  loop
    select id into v_id from public.recurring_bookings
    where court_id = e.court_id and company_name = e.company and day_of_week = e.dow
      and start_time = e.start_t and end_time = e.end_t and court_type::text = 'full_court'
    limit 1;
    if v_id is null then
      insert into public.recurring_bookings (court_id, company_name, day_of_week, start_time, end_time, court_type,
                                             price_lkr, date_from, date_to, notes, is_active)
      values (e.court_id, e.company, e.dow, e.start_t, e.end_t, 'full_court', 0, v_from, v_no_end,
              'Weekly block from Praneeth''s schedule (28 Dec 2026)', true)
      returning id into v_id;
    end if;

    select max(slot_date) into v_last from public.slots where court_id = e.court_id;
    v_res := public._apply_recurring_booking(v_id, greatest(v_from, v_today), v_last);

    insert into _ag_result values ('weekly block', e.company,
      case when e.court_id = v_sm then 'St. Mary''s' else 'Solo' end, v_days[e.dow + 1],
      to_char(e.start_t, 'HH24:MI') || '-' || to_char(e.end_t, 'HH24:MI'),
      (v_res->>'created')::int, (v_res->>'converted')::int, (v_res->>'already_blocked')::int, v_res->'conflict_dates');
    v_id := null;
  end loop;

  perform public.write_audit(null, 'system', 'schedule.weekly_blocks_dec2026', 'courts', null,
    jsonb_build_object('closing_slots_removed', v_removed));
end $$;

select step, name, court, day, time_range, created, converted, already_blocked, clash_dates from _ag_result;
