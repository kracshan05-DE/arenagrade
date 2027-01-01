-- ArenaGrade 1600 (1 January 2027): payments for recurring bookings.
--
-- Recurring bookings (academy, company and club sessions) are paid offline.
-- This adds, without touching any existing table's rows:
--   * recurring_payments        one row per session (recurring booking + date):
--                               paid / unpaid, amount, who changed it, when.
--                               UNIQUE (recurring_id, occurrence_date), so a
--                               session can be counted at most once.
--   * recurring_payment_events  append-only history of every change.
--   * admin_set_recurring_payment()   the only way to write either table.
--   * admin_recurring_occurrences()   sessions in a date range with status.
--   * recurring_payment_reminders_due()  unpaid sessions starting within the
--                               next hour (for the admin SMS), service role.
--   * report_recurring_day()    figures for the 11 PM email, service role.
--
-- A session "needs payment" when its recurring booking has a price above 0.
-- Revenue counts only sessions marked paid, at the recorded amount.
-- Safe to re-run. Depends on 0100-1500.

create table if not exists public.recurring_payments (
  id bigint generated always as identity primary key,
  recurring_id uuid not null references public.recurring_bookings(id) on delete restrict,
  occurrence_date date not null,
  status text not null default 'unpaid' check (status in ('paid', 'unpaid')),
  amount_lkr numeric(10, 2) not null default 0 check (amount_lkr >= 0),
  paid_at timestamptz,
  note text check (char_length(note) <= 300),
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (recurring_id, occurrence_date),
  check ((status = 'paid') = (paid_at is not null))
);
create index if not exists recurring_payments_date_idx on public.recurring_payments (occurrence_date);
create index if not exists recurring_payments_paid_at_idx on public.recurring_payments (paid_at) where status = 'paid';

create table if not exists public.recurring_payment_events (
  id bigint generated always as identity primary key,
  payment_id bigint not null references public.recurring_payments(id) on delete restrict,
  from_status text,
  to_status text not null,
  amount_lkr numeric(10, 2) not null,
  note text,
  actor uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists recurring_payment_events_payment_idx on public.recurring_payment_events (payment_id, created_at);

-- Optional contact for the client (new, empty columns; existing rows unchanged).
alter table public.recurring_bookings add column if not exists contact_name text;
alter table public.recurring_bookings add column if not exists contact_phone text;
do $$ begin
  alter table public.recurring_bookings add constraint recurring_contact_len
    check (char_length(contact_name) <= 80 and char_length(contact_phone) <= 20) not valid;
exception when duplicate_object then null; end $$;

-- Payment reminders sent to the client (who, when, how).
create table if not exists public.recurring_payment_reminders (
  id bigint generated always as identity primary key,
  recurring_id uuid not null references public.recurring_bookings(id) on delete restrict,
  occurrence_date date not null,
  channel text not null check (channel in ('sms', 'whatsapp', 'copy')),
  sent_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists recurring_payment_reminders_idx on public.recurring_payment_reminders (recurring_id, occurrence_date);

-- Admins read; nobody writes directly (only through the function below).
alter table public.recurring_payments enable row level security;
alter table public.recurring_payment_events enable row level security;
alter table public.recurring_payment_reminders enable row level security;
revoke all on public.recurring_payment_reminders from anon, authenticated;
grant select on public.recurring_payment_reminders to authenticated;
drop policy if exists recurring_payment_reminders_admin_read on public.recurring_payment_reminders;
create policy recurring_payment_reminders_admin_read on public.recurring_payment_reminders for select to authenticated using ((select public.is_super_admin()));
revoke all on public.recurring_payments, public.recurring_payment_events from anon, authenticated;
grant select on public.recurring_payments, public.recurring_payment_events to authenticated;
drop policy if exists recurring_payments_admin_read on public.recurring_payments;
create policy recurring_payments_admin_read on public.recurring_payments for select to authenticated using ((select public.is_super_admin()));
drop policy if exists recurring_payment_events_admin_read on public.recurring_payment_events;
create policy recurring_payment_events_admin_read on public.recurring_payment_events for select to authenticated using ((select public.is_super_admin()));

-- Is p_date one of this recurring booking's days?
create or replace function public._recurring_occurs_on(r public.recurring_bookings, p_date date)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_date between r.date_from and r.date_to and extract(dow from p_date) = r.day_of_week
$$;
revoke all on function public._recurring_occurs_on(public.recurring_bookings, date) from public, anon, authenticated;

-- Is the session actually on the calendar (its slots are blocked for it)?
-- False when the date was skipped for a clash, or an admin unblocked it.
create or replace function public._recurring_scheduled_on(p_recurring_id uuid, p_date date)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.recurring_bookings r
    join public.slots s on s.court_id = r.court_id and s.court_type::text = r.court_type::text
    where r.id = p_recurring_id and s.slot_date = p_date and s.status::text = 'blocked'
      and coalesce(s.internal_reason, '') = r.company_name
      and public.slot_period(s.slot_date, s.start_time, s.end_time) && public.slot_period(p_date, r.start_time, r.end_time))
$$;
revoke all on function public._recurring_scheduled_on(uuid, date) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Mark one session paid or unpaid.
-- Errors: forbidden, recurring_not_found, not_an_occurrence, invalid_status, invalid_amount
-- ---------------------------------------------------------------------------
create or replace function public.admin_set_recurring_payment(
  p_recurring_id uuid, p_date date, p_status text, p_amount numeric default null, p_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  r public.recurring_bookings%rowtype;
  p public.recurring_payments%rowtype;
  v_from text;
  v_amount numeric(10, 2);
begin
  if not public.is_super_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_status not in ('paid', 'unpaid') then
    raise exception 'invalid_status' using errcode = '22023';
  end if;
  select * into r from public.recurring_bookings where id = p_recurring_id;
  if not found then
    raise exception 'recurring_not_found' using errcode = 'P0002';
  end if;
  if not public._recurring_occurs_on(r, p_date) then
    raise exception 'not_an_occurrence' using errcode = '22023';
  end if;
  v_amount := coalesce(p_amount, r.price_lkr, 0);
  if v_amount < 0 or v_amount > 1000000 then
    raise exception 'invalid_amount' using errcode = '22023';
  end if;

  -- Serialise changes to the same session.
  perform pg_advisory_xact_lock(hashtextextended('recurring_payment:' || p_recurring_id::text || ':' || p_date::text, 0));
  select * into p from public.recurring_payments where recurring_id = p_recurring_id and occurrence_date = p_date;
  v_from := p.status;

  if found and p.status = p_status and p.amount_lkr = v_amount and (p_note is null or p_note = p.note) then
    return jsonb_build_object('changed', false, 'id', p.id, 'status', p.status, 'amount_lkr', p.amount_lkr);
  end if;

  insert into public.recurring_payments (recurring_id, occurrence_date, status, amount_lkr, paid_at, note, updated_by, updated_at)
  values (p_recurring_id, p_date, p_status, v_amount, case when p_status = 'paid' then now() end, left(p_note, 300), v_uid, now())
  on conflict (recurring_id, occurrence_date) do update
    set status = excluded.status,
        amount_lkr = excluded.amount_lkr,
        paid_at = case when excluded.status = 'paid' then coalesce(case when public.recurring_payments.status = 'paid' then public.recurring_payments.paid_at end, now()) end,
        note = coalesce(excluded.note, public.recurring_payments.note),
        updated_by = excluded.updated_by,
        updated_at = now()
  returning * into p;

  insert into public.recurring_payment_events (payment_id, from_status, to_status, amount_lkr, note, actor)
  values (p.id, v_from, p.status, p.amount_lkr, left(p_note, 300), v_uid);

  perform public.write_audit(v_uid, 'admin', 'recurring.payment', 'recurring_booking', p_recurring_id::text,
    jsonb_build_object('date', p_date, 'from', v_from, 'to', p.status, 'amount_lkr', p.amount_lkr));

  return jsonb_build_object('changed', true, 'id', p.id, 'status', p.status, 'amount_lkr', p.amount_lkr, 'paid_at', p.paid_at);
end $$;
revoke all on function public.admin_set_recurring_payment(uuid, date, text, numeric, text) from public, anon;
grant execute on function public.admin_set_recurring_payment(uuid, date, text, numeric, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Sessions between two dates (max 120 days), with payment status.
-- ---------------------------------------------------------------------------
drop function if exists public.admin_recurring_occurrences(date, date);
create function public.admin_recurring_occurrences(p_from date, p_to date)
returns table (
  recurring_id uuid, company_name text, court_name text, court_type text, occurrence_date date,
  start_time time, end_time time, is_active boolean, scheduled boolean, needs_payment boolean,
  price_lkr numeric, status text, amount_lkr numeric, paid_at timestamptz,
  updated_at timestamptz, updated_by_name text, note text,
  contact_phone text, reminder_count integer, last_reminded_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.is_super_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_to < p_from or (p_to - p_from) > 120 then
    raise exception 'invalid_date_range' using errcode = '22023';
  end if;
  return query
    select r.id, r.company_name::text, c.name::text, r.court_type::text, d::date,
           r.start_time, r.end_time, coalesce(r.is_active, true),
           public._recurring_scheduled_on(r.id, d::date),
           coalesce(r.price_lkr, 0) > 0,
           coalesce(r.price_lkr, 0)::numeric,
           coalesce(p.status, 'unpaid'),
           coalesce(p.amount_lkr, r.price_lkr, 0)::numeric,
           p.paid_at, p.updated_at,
           coalesce(nullif(trim(pr.full_name), ''), u.email)::text,
           p.note,
           r.contact_phone,
           (select count(*)::int from public.recurring_payment_reminders m where m.recurring_id = r.id and m.occurrence_date = d::date),
           (select max(m.created_at) from public.recurring_payment_reminders m where m.recurring_id = r.id and m.occurrence_date = d::date)
    from public.recurring_bookings r
    join public.courts c on c.id = r.court_id
    cross join generate_series(greatest(p_from, r.date_from), least(p_to, r.date_to), interval '1 day') d
    left join public.recurring_payments p on p.recurring_id = r.id and p.occurrence_date = d::date
    left join public.profiles pr on pr.id = p.updated_by
    left join auth.users u on u.id = p.updated_by
    where extract(dow from d) = r.day_of_week
    order by d, r.start_time, c.name, r.company_name;
end $$;
revoke all on function public.admin_recurring_occurrences(date, date) from public, anon;
grant execute on function public.admin_recurring_occurrences(date, date) to authenticated;

-- ---------------------------------------------------------------------------
-- Unpaid sessions that start within the next p_minutes (default 60) and have
-- not started yet. Only active bookings with a price, only sessions that are
-- on the calendar. The SMS is sent once per session (notification log key).
-- ---------------------------------------------------------------------------
-- Returns a JSON array of {recurring_id, occurrence_date, company_name,
-- court_name, start_time 'HH24:MI', end_time, amount_lkr}.
drop function if exists public.recurring_payment_reminders_due(integer);
create function public.recurring_payment_reminders_due(p_minutes integer default 60)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with now_c as (select public.colombo_now() as t),
  due as (
  select r.id as recurring_id, d.d as occurrence_date, r.company_name::text as company_name, c.name::text as court_name,
         r.start_time, r.end_time, coalesce(p.amount_lkr, r.price_lkr)::numeric as amount_lkr
  from now_c
  cross join lateral (select (now_c.t)::date as d union select (now_c.t)::date + 1) d
  cross join public.recurring_bookings r
  join public.courts c on c.id = r.court_id
  left join public.recurring_payments p on p.recurring_id = r.id and p.occurrence_date = d.d
  where coalesce(r.is_active, true) and coalesce(r.price_lkr, 0) > 0
    and public._recurring_occurs_on(r, d.d)
    and coalesce(p.status, 'unpaid') = 'unpaid'
    and (d.d + r.start_time) > now_c.t
    and (d.d + r.start_time) <= now_c.t + make_interval(mins => greatest(1, least(p_minutes, 240)))
    and public._recurring_scheduled_on(r.id, d.d))
  select coalesce(jsonb_agg(jsonb_build_object(
           'recurring_id', recurring_id, 'occurrence_date', occurrence_date::text,
           'company_name', company_name, 'court_name', court_name,
           'start_time', to_char(start_time, 'HH24:MI'), 'end_time', to_char(end_time, 'HH24:MI'),
           'amount_lkr', amount_lkr) order by occurrence_date, start_time, company_name), '[]'::jsonb)
  from due
$$;
revoke all on function public.recurring_payment_reminders_due(integer) from public, anon, authenticated;
grant execute on function public.recurring_payment_reminders_due(integer) to service_role;

-- ---------------------------------------------------------------------------
-- 11 PM email: recurring sessions on p_day, and payments recorded in the
-- report window [p_day - 1 23:00, p_day 23:00) Asia/Colombo.
-- ---------------------------------------------------------------------------
create or replace function public.report_recurring_day(p_day date)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with w as (select ((p_day - 1)::timestamp + time '23:00') at time zone 'Asia/Colombo' as d0,
                    (p_day::timestamp + time '23:00') at time zone 'Asia/Colombo' as d1),
  s as (
    select r.company_name::text as name, c.name::text as court, r.start_time, r.end_time,
           coalesce(r.price_lkr, 0) > 0 as needs_payment,
           coalesce(p.status, 'unpaid') as status, coalesce(p.amount_lkr, r.price_lkr, 0) as amount
    from public.recurring_bookings r
    join public.courts c on c.id = r.court_id
    left join public.recurring_payments p on p.recurring_id = r.id and p.occurrence_date = p_day
    where coalesce(r.is_active, true) and public._recurring_occurs_on(r, p_day)
      and public._recurring_scheduled_on(r.id, p_day))
  select jsonb_build_object(
    'sessions', coalesce((select jsonb_agg(jsonb_build_object('name', name, 'court', court,
        'start', to_char(start_time, 'HH24:MI'), 'end', to_char(end_time, 'HH24:MI'),
        'needs_payment', needs_payment, 'status', status, 'amount_lkr', amount) order by start_time, court, name) from s), '[]'::jsonb),
    'paid_for_day_lkr', (select coalesce(sum(amount), 0) from s where status = 'paid'),
    'unpaid_count', (select count(*) from s where needs_payment and status = 'unpaid'),
    'unpaid_lkr', (select coalesce(sum(amount), 0) from s where needs_payment and status = 'unpaid'),
    'received_in_period_lkr', (select coalesce(sum(p.amount_lkr), 0) from public.recurring_payments p, w
                               where p.status = 'paid' and p.paid_at >= w.d0 and p.paid_at < w.d1),
    'received_in_period_count', (select count(*) from public.recurring_payments p, w
                                 where p.status = 'paid' and p.paid_at >= w.d0 and p.paid_at < w.d1)
  )
$$;
revoke all on function public.report_recurring_day(date) from public, anon, authenticated;
grant execute on function public.report_recurring_day(date) to service_role;

-- ---------------------------------------------------------------------------
-- Payment history for one session (newest first), with the admin's name.
-- ---------------------------------------------------------------------------
create or replace function public.admin_recurring_payment_history(p_recurring_id uuid, p_date date)
returns table (id bigint, from_status text, to_status text, amount_lkr numeric, note text,
               created_at timestamptz, actor_name text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.is_super_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return query
    select e.id, e.from_status, e.to_status, e.amount_lkr, e.note, e.created_at,
           coalesce(nullif(trim(pr.full_name), ''), u.email, 'Admin')::text
    from public.recurring_payments p
    join public.recurring_payment_events e on e.payment_id = p.id
    left join public.profiles pr on pr.id = e.actor
    left join auth.users u on u.id = e.actor
    where p.recurring_id = p_recurring_id and p.occurrence_date = p_date
    order by e.id desc;
end $$;
revoke all on function public.admin_recurring_payment_history(uuid, date) from public, anon;
grant execute on function public.admin_recurring_payment_history(uuid, date) to authenticated;

-- ---------------------------------------------------------------------------
-- Payment reminder to the client for one unpaid session.
-- p_log = false: check and return the facts for the message (nothing saved).
-- p_log = true:  record that the reminder was sent (after it was sent).
-- Errors: forbidden, invalid_channel, recurring_not_found, not_an_occurrence,
--         no_charge (price 0), already_paid, no_contact_phone (sms/whatsapp).
-- ---------------------------------------------------------------------------
create or replace function public.admin_recurring_reminder(p_recurring_id uuid, p_date date, p_channel text, p_log boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.recurring_bookings;
  v_court text;
  v_status text;
  v_amount numeric;
  v_count int;
begin
  if not public.is_super_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_channel is null or p_channel not in ('sms', 'whatsapp', 'copy') then
    raise exception 'invalid_channel' using errcode = '22023';
  end if;
  select * into r from public.recurring_bookings where id = p_recurring_id;
  if not found then
    raise exception 'recurring_not_found' using errcode = 'P0002';
  end if;
  if not public._recurring_occurs_on(r, p_date) then
    raise exception 'not_an_occurrence' using errcode = '22023';
  end if;
  if coalesce(r.price_lkr, 0) <= 0 then
    raise exception 'no_charge' using errcode = '22023';
  end if;
  select p.status, p.amount_lkr into v_status, v_amount
  from public.recurring_payments p where p.recurring_id = r.id and p.occurrence_date = p_date;
  if v_status = 'paid' then
    raise exception 'already_paid' using errcode = '22023';
  end if;
  if p_channel <> 'copy' and nullif(trim(coalesce(r.contact_phone, '')), '') is null then
    raise exception 'no_contact_phone' using errcode = '22023';
  end if;
  select c.name into v_court from public.courts c where c.id = r.court_id;

  if p_log then
    insert into public.recurring_payment_reminders (recurring_id, occurrence_date, channel, sent_by)
    values (r.id, p_date, p_channel, auth.uid());
    perform public.write_audit(auth.uid(), 'admin', 'recurring.reminder', 'recurring_booking', r.id::text,
      jsonb_build_object('date', p_date, 'channel', p_channel));
  end if;
  select count(*) into v_count from public.recurring_payment_reminders m where m.recurring_id = r.id and m.occurrence_date = p_date;

  return jsonb_build_object(
    'company_name', r.company_name, 'contact_name', r.contact_name, 'contact_phone', r.contact_phone,
    'court_name', v_court, 'date', p_date::text,
    'start_time', to_char(r.start_time, 'HH24:MI'), 'end_time', to_char(r.end_time, 'HH24:MI'),
    'amount_lkr', coalesce(v_amount, r.price_lkr), 'reminder_count', v_count);
end $$;
revoke all on function public.admin_recurring_reminder(uuid, date, text, boolean) from public, anon;
grant execute on function public.admin_recurring_reminder(uuid, date, text, boolean) to authenticated;
