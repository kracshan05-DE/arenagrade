-- ArenaGrade 1200: 1-hour bookings and half courts on any day (owner
-- decisions, 7 December 2026).
--
--   1. Half courts before the cut-off (default 14:00) on EVERY day, weekends
--      and holidays included: the weekend full-court-only rule is switched off
--      on every court and upcoming full-court-only dates are cleared. (The
--      admin switches stay, so the rule can be turned back on later.)
--   2. 1-hour bookings: courts with 2-hour slots move to 1-hour slots, and the
--      longest booking doubles (e.g. 1 x 2h becomes 2 x 1h), so customers can
--      book 1 hour or 2 hours. Prices are per hour, so totals do not change.
--   3. Slot generation never creates a slot that overlaps an existing slot of
--      a different length (for example a 1-hour slot inside an old 2-hour one).
--   4. admin_rebuild_court_slots(): replaces a court's future unbooked slots
--      with fresh ones that follow the court's current settings. Booked, held
--      and blocked slots, and any slot with booking or payment history, are
--      never touched.
--
-- After running this, rebuild each court's upcoming slots from
-- Admin > Slots > "Rebuild slots" (nothing is regenerated automatically).
-- Safe to re-run. Depends on 0100-1100.

-- ---------------------------------------------------------------------------
-- 1 and 2. Court settings (recorded by the catalogue audit trigger from 1100)
-- ---------------------------------------------------------------------------
update public.courts
set weekend_full_court_only = false
where weekend_full_court_only;

delete from public.full_court_only_dates
where day >= (public.colombo_now())::date;

update public.courts
set slot_duration_hrs = 1,
    max_consecutive_slots = least(4, greatest(1, coalesce(max_consecutive_slots, 1)) * 2)
where slot_duration_hrs = 2;

-- ---------------------------------------------------------------------------
-- 3. Generator: same as migration 1000, plus the overlap guard.
-- ---------------------------------------------------------------------------
create or replace function public._generate_court_slots(p_court_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c public.courts%rowtype;
  v_date date;
  v_start_min integer;
  v_end_min integer;
  v_len integer;
  v_m integer;
  v_s time;
  v_e time;
  v_type text;
  v_price numeric;
  v_full_only boolean;
  v_created integer := 0;
  v_existing integer := 0;
  v_overlap integer := 0;
  v_rows integer;
begin
  select * into c from public.courts x where x.id = p_court_id;
  if not found then
    raise exception 'court_not_found' using errcode = 'P0002';
  end if;
  if p_to < p_from or (p_to - p_from) > 120 then
    raise exception 'invalid_date_range' using errcode = '22023';
  end if;

  v_start_min := extract(hour from c.operating_start)::int * 60 + extract(minute from c.operating_start)::int;
  v_end_min := extract(hour from c.operating_end)::int * 60 + extract(minute from c.operating_end)::int;
  if v_end_min = 0 then v_end_min := 1440; end if;
  v_len := c.slot_duration_hrs * 60;
  if v_len <= 0 or v_end_min <= v_start_min then
    raise exception 'court_hours_invalid' using errcode = 'P0001';
  end if;

  for v_date in select d::date from generate_series(p_from, p_to, interval '1 day') d loop
    v_full_only := public.is_full_court_only_day(c.id, v_date);
    v_m := v_start_min;
    while v_m + v_len <= v_end_min loop
      v_s := make_time(v_m / 60, v_m % 60, 0);
      v_e := case when v_m + v_len = 1440 then time '00:00' else make_time((v_m + v_len) / 60, (v_m + v_len) % 60, 0) end;

      -- A slot of a different length already covers part of this period:
      -- leave the period alone rather than offer two overlapping grids.
      if exists (
        select 1 from public.slots x
        where x.court_id = c.id
          and x.slot_date between v_date - 1 and v_date + 1
          and public.slot_period(x.slot_date, x.start_time, x.end_time) && public.slot_period(v_date, v_s, v_e)
          and public.slot_period(x.slot_date, x.start_time, x.end_time) <> public.slot_period(v_date, v_s, v_e)
      ) then
        v_overlap := v_overlap + 1;
      else
        foreach v_type in array case
            when coalesce(c.has_half_court, false) and not v_full_only and v_s < coalesce(c.half_court_cutoff, time '14:00')
              then array['full_court', 'half_a', 'half_b']
            else array['full_court'] end
        loop
          v_price := public.court_hourly_price(c.id, v_type, v_s);
          if v_price is null or v_price <= 0 then
            raise exception 'pricing_missing' using errcode = 'P0001',
              detail = format('No hourly price for %s at %s on court %s', v_type, v_s, c.id);
          end if;
          insert into public.slots (court_id, slot_date, start_time, end_time, court_type, status, price_lkr, version)
          values (c.id, v_date, v_s, v_e, v_type, 'available', round(v_price * v_len / 60.0, 2), 0)
          on conflict do nothing;
          get diagnostics v_rows = row_count;
          if v_rows > 0 then v_created := v_created + 1; else v_existing := v_existing + 1; end if;
        end loop;
      end if;
      v_m := v_m + v_len;
    end loop;
  end loop;

  return jsonb_build_object('court_id', c.id, 'from', p_from, 'to', p_to, 'created', v_created,
    'already_existed', v_existing, 'skipped_overlap', v_overlap);
end $$;
revoke all on function public._generate_court_slots(uuid, date, date) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 4. Rebuild a court's upcoming slots
-- Errors: forbidden, court_not_found, invalid_date_range, date_in_past,
--         pricing_missing, court_hours_invalid
-- ---------------------------------------------------------------------------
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

  -- Only free slots with no history at all. A hold that commits first turns
  -- its slot to 'locked', and the status check is re-evaluated on that row,
  -- so a slot being held right now is never removed.
  delete from public.slots s
  where s.court_id = p_court_id
    and s.slot_date between p_from and p_to
    and s.status::text = 'available'
    and not exists (select 1 from public.bookings b where b.slot_id = s.id)
    and not exists (select 1 from public.booking_slots bs where bs.slot_id = s.id)
    and not exists (select 1 from public.payment_attempts a where a.slot_id = s.id or s.id = any(a.slot_ids));
  get diagnostics v_removed = row_count;

  v_gen := public._generate_court_slots(p_court_id, p_from, p_to);

  select count(*) into v_kept
  from public.slots s
  where s.court_id = p_court_id and s.slot_date between p_from and p_to and s.status::text <> 'available';

  perform public.write_audit(auth.uid(), 'admin', 'slots.rebuild', 'court', p_court_id::text,
    jsonb_build_object('from', p_from, 'to', p_to, 'removed', v_removed, 'created', v_gen -> 'created',
                       'skipped_overlap', v_gen -> 'skipped_overlap', 'kept_booked_held_blocked', v_kept));

  return jsonb_build_object('removed', v_removed, 'created', v_gen -> 'created',
    'skipped_overlap', v_gen -> 'skipped_overlap', 'kept_booked_held_blocked', v_kept);
end $$;
revoke all on function public.admin_rebuild_court_slots(uuid, date, date) from public, anon;
grant execute on function public.admin_rebuild_court_slots(uuid, date, date) to authenticated;
