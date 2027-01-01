// Migration 1600: paid/unpaid for recurring sessions, history, reminders, report.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDb } from './helpers'

let db: TestDb
let admin: string
beforeEach(async () => {
  db = await TestDb.create()
  admin = await db.user({ role: 'super_admin' })
  await db.su.query(`update public.profiles set full_name = 'Rakka' where id = $1`, [admin])
})
afterEach(async () => { await db.close() })

const q = async <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => (await db.su.query(sql, p)).rows as T[]
const asAdmin = <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => db.as<T>('authenticated', admin, sql, p)

async function court() {
  return (await q<{ id: string }>(`insert into public.courts (name, has_half_court, operating_start, operating_end, slot_duration_hrs, max_consecutive_slots, is_active)
    values ('St Mary''s', false, '05:00', '22:00', 1, 2, true) returning id`))[0].id
}
/** Recurring booking on the weekday of `date`, with its slot blocked that day (as Generate does). */
async function recurring(c: string, date: string, start: string, end: string, price: number, name = 'WSO2', opts: { active?: boolean; block?: boolean } = {}) {
  const dow = (await q<{ d: number }>(`select extract(dow from $1::date)::int d`, [date]))[0].d
  const id = (await q<{ id: string }>(`insert into public.recurring_bookings (court_id, company_name, day_of_week, start_time, end_time, court_type, price_lkr, date_from, date_to, is_active)
    values ($1, $2, $3, $4, $5, 'full_court', $6, $7::date - 14, '2099-12-31', $8) returning id`, [c, name, dow, start, end, price, date, opts.active ?? true]))[0].id
  if (opts.block ?? true) {
    await q(`insert into public.slots (court_id, slot_date, start_time, end_time, court_type, status, price_lkr, internal_reason, version)
      values ($1, $2, $3, $4, 'full_court', 'blocked', 0, $5, 0)`, [c, date, start, end, name])
  }
  return id
}
const setPay = (id: string, date: string, status: string, amount: number | null = null, note: string | null = null) =>
  asAdmin<{ r: Record<string, unknown> }>(`select public.admin_set_recurring_payment($1, $2::date, $3, $4, $5) as r`, [id, date, status, amount, note]).then((x) => x[0].r)
const paidTotal = async () => Number((await q<{ s: string }>(`select coalesce(sum(amount_lkr), 0) s from public.recurring_payments where status = 'paid'`))[0].s)

describe('marking recurring sessions paid or unpaid', () => {
  it('counts a session once, follows paid -> unpaid, and keeps a full history', async () => {
    const c = await court()
    const id = await recurring(c, '2027-03-02', '17:00', '20:00', 15000)

    expect(await setPay(id, '2027-03-02', 'paid')).toMatchObject({ changed: true, status: 'paid', amount_lkr: 15000 })
    // Pressing Paid again changes nothing and never counts twice.
    expect(await setPay(id, '2027-03-02', 'paid')).toMatchObject({ changed: false })
    expect(await paidTotal()).toBe(15000)
    expect((await q(`select count(*)::int n from public.recurring_payments`))[0].n).toBe(1)

    // A second session of the same booking is a separate row.
    await setPay(id, '2027-03-09', 'paid', 12000, 'Cash, half price')
    expect(await paidTotal()).toBe(27000)

    await setPay(id, '2027-03-02', 'unpaid', null, 'Cheque bounced')
    expect(await paidTotal()).toBe(12000)
    const row = (await q(`select status, paid_at, updated_by from public.recurring_payments where occurrence_date = '2027-03-02'`))[0]
    expect(row).toMatchObject({ status: 'unpaid', paid_at: null, updated_by: admin })

    const history = await q(`select e.from_status, e.to_status, e.amount_lkr::int amount, e.note, e.actor = $1 as by_admin, e.created_at is not null as timed
      from public.recurring_payment_events e join public.recurring_payments p on p.id = e.payment_id
      where p.occurrence_date = '2027-03-02' order by e.id`, [admin])
    const viaRpc = await asAdmin<{ to_status: string; actor_name: string }>(`select to_status, actor_name from public.admin_recurring_payment_history($1, '2027-03-02')`, [id])
    expect(viaRpc).toEqual([{ to_status: 'unpaid', actor_name: 'Rakka' }, { to_status: 'paid', actor_name: 'Rakka' }])
    expect(history).toEqual([
      { from_status: null, to_status: 'paid', amount: 15000, note: null, by_admin: true, timed: true },
      { from_status: 'paid', to_status: 'unpaid', amount: 15000, note: 'Cheque bounced', by_admin: true, timed: true },
    ])
  })

  it('keeps the original paid time when only the amount is corrected', async () => {
    const c = await court()
    const id = await recurring(c, '2027-03-02', '17:00', '20:00', 15000)
    await setPay(id, '2027-03-02', 'paid')
    const first = (await q<{ t: string }>(`select paid_at::text t from public.recurring_payments`))[0].t
    await setPay(id, '2027-03-02', 'paid', 14000)
    const after = (await q<{ t: string; a: string }>(`select paid_at::text t, amount_lkr::text a from public.recurring_payments`))[0]
    expect(after).toEqual({ t: first, a: '14000.00' })
  })

  it('refuses dates that are not sessions, bad input, and non-admins; nobody can write the tables directly', async () => {
    const c = await court()
    const id = await recurring(c, '2027-03-02', '17:00', '20:00', 15000) // a Tuesday
    await expect(setPay(id, '2027-03-03', 'paid')).rejects.toThrow(/not_an_occurrence/)
    await expect(setPay(id, '2027-03-02', 'maybe')).rejects.toThrow(/invalid_status/)
    await expect(setPay(id, '2027-03-02', 'paid', -5)).rejects.toThrow(/invalid_amount/)

    const customer = await db.user()
    await expect(db.as('authenticated', customer, `select public.admin_set_recurring_payment($1, '2027-03-02', 'paid', null, null)`, [id])).rejects.toThrow(/forbidden/)
    await expect(db.as('anon', null, `select public.admin_set_recurring_payment($1, '2027-03-02', 'paid', null, null)`, [id])).rejects.toThrow(/permission denied/)
    await setPay(id, '2027-03-02', 'paid')
    expect(await db.as('authenticated', customer, `select * from public.recurring_payments`)).toEqual([])
    await expect(asAdmin(`insert into public.recurring_payments (recurring_id, occurrence_date, status, amount_lkr, paid_at) values ($1, '2027-03-09', 'paid', 1, now())`, [id])).rejects.toThrow(/permission denied/)
    await expect(asAdmin(`update public.recurring_payments set amount_lkr = 1`)).rejects.toThrow(/permission denied/)
    await expect(asAdmin(`delete from public.recurring_payment_events`)).rejects.toThrow(/permission denied/)
  })

  it('a recurring booking with payment history cannot be deleted (deactivate it instead)', async () => {
    const c = await court()
    const id = await recurring(c, '2027-03-02', '17:00', '20:00', 15000)
    await setPay(id, '2027-03-02', 'paid')
    await expect(asAdmin(`delete from public.recurring_bookings where id = $1`, [id])).rejects.toThrow(/foreign key|violates/)
    const other = await recurring(c, '2027-03-03', '17:00', '18:00', 0, 'Club')
    await asAdmin(`delete from public.slots where internal_reason = 'Club'`)
    await asAdmin(`delete from public.recurring_bookings where id = $1`, [other]) // no payments: still deletable
  })

  it('lists sessions with status, amount and who updated them', async () => {
    const c = await court()
    const id = await recurring(c, '2027-03-02', '17:00', '20:00', 15000)
    await setPay(id, '2027-03-09', 'paid')
    const rows = await asAdmin<Record<string, unknown>>(`select occurrence_date::text d, status, amount_lkr::int amount, needs_payment, scheduled, updated_by_name
      from public.admin_recurring_occurrences('2027-03-01', '2027-03-15')`)
    expect(rows).toEqual([
      { d: '2027-03-02', status: 'unpaid', amount: 15000, needs_payment: true, scheduled: true, updated_by_name: null },
      { d: '2027-03-09', status: 'paid', amount: 15000, needs_payment: true, scheduled: false, updated_by_name: 'Rakka' },
    ])
  })
})

describe('unpaid reminder one hour before the start', () => {
  /** A session on today's (Colombo) date or tomorrow, starting `mins` minutes from now. */
  async function sessionIn(c: string, mins: number, price = 15000, opts: { active?: boolean; block?: boolean; name?: string } = {}) {
    const t = (await q<{ d: string; s: string; e: string }>(`select (x)::date::text d, to_char(x, 'HH24:MI') s, to_char(x + interval '1 hour', 'HH24:MI') e
      from (select date_trunc('minute', public.colombo_now()) + make_interval(mins => $1) x) y`, [mins]))[0]
    return { id: await recurring(c, t.d, t.s, t.e, price, opts.name ?? `Team ${mins}`, opts), date: t.d }
  }
  const due = async () => ((await q<{ r: { company_name: string }[] }>(`select public.recurring_payment_reminders_due(60) r`))[0].r).map((x) => x.company_name).sort()

  it('includes only unpaid, priced, active, scheduled sessions starting within the next hour', async () => {
    const c = await court()
    await sessionIn(c, 40)                                  // due
    const paid = await sessionIn(c, 50, 15000, { name: 'Paid team' })
    await setPay(paid.id, paid.date, 'paid')                // paid: not due
    await sessionIn(c, 30, 0, { name: 'IIMPACT' })          // price 0: no payment expected
    await sessionIn(c, 20, 15000, { name: 'Paused', active: false })
    await sessionIn(c, 45, 15000, { name: 'Unblocked', block: false }) // not on the calendar that day
    await sessionIn(c, 90, 15000, { name: 'Later' })        // more than an hour away
    await sessionIn(c, -10, 15000, { name: 'Started' })     // already started
    if ((await q(`select (public.colombo_now() + interval '90 minutes')::date = public.colombo_now()::date as same`))[0].same) {
      expect(await due()).toEqual(['Team 40'])
    } else {
      expect(await due()).toContain('Team 40')
    }
    await expect(db.as('authenticated', admin, `select * from public.recurring_payment_reminders_due(60)`)).rejects.toThrow(/permission denied/)
  })
})

describe('11 PM report figures', () => {
  it('shows the day\'s sessions, paid and unpaid, and payments recorded in the report window', async () => {
    const c = await court()
    const a = await recurring(c, '2027-03-02', '16:00', '17:00', 0, 'IIMPACT Academy')
    const b = await recurring(c, '2027-03-02', '17:00', '20:00', 15000, 'WSO2')
    void a
    await setPay(b, '2027-03-02', 'paid')
    await q(`update public.recurring_payments set paid_at = '2027-03-02 12:00+05:30'`)
    const r = (await q<{ r: Record<string, unknown> }>(`select public.report_recurring_day('2027-03-02') r`))[0].r
    expect(r).toMatchObject({ paid_for_day_lkr: 15000, unpaid_count: 0, unpaid_lkr: 0, received_in_period_lkr: 15000, received_in_period_count: 1 })
    expect((r.sessions as { name: string; status: string }[]).map((s) => `${s.name}:${s.status}`)).toEqual(['IIMPACT Academy:unpaid', 'WSO2:paid'])
    const next = (await q<{ r: Record<string, unknown> }>(`select public.report_recurring_day('2027-03-03') r`))[0].r
    expect(next).toMatchObject({ received_in_period_lkr: 0, sessions: [] })
  })
})

describe('client payment reminders', () => {
  const remind = (id: string, date: string, channel: string, log = false) =>
    asAdmin<{ r: Record<string, unknown> }>(`select public.admin_recurring_reminder($1, $2::date, $3, $4) r`, [id, date, channel, log]).then((x) => x[0].r)

  it('returns the facts, logs only when asked, and refuses paid, free or contactless sessions', async () => {
    const c = await court()
    const id = await recurring(c, '2027-03-02', '17:00', '20:00', 15000)
    await expect(remind(id, '2027-03-02', 'sms')).rejects.toThrow(/no_contact_phone/)
    expect(await remind(id, '2027-03-02', 'copy')).toMatchObject({ company_name: 'WSO2', amount_lkr: 15000, reminder_count: 0 })
    await q(`update public.recurring_bookings set contact_name = 'Nimal', contact_phone = '0771234567' where id = $1`, [id])
    expect(await remind(id, '2027-03-02', 'whatsapp')).toMatchObject({ contact_name: 'Nimal', start_time: '17:00', end_time: '20:00', reminder_count: 0 })
    expect(await remind(id, '2027-03-02', 'sms', true)).toMatchObject({ reminder_count: 1 })
    await remind(id, '2027-03-02', 'whatsapp', true)
    const row = (await asAdmin(`select reminder_count, last_reminded_at is not null as has_last, contact_phone from public.admin_recurring_occurrences('2027-03-02', '2027-03-02')`))[0]
    expect(row).toEqual({ reminder_count: 2, has_last: true, contact_phone: '0771234567' })
    expect((await q(`select sent_by = $1 as by_admin from public.recurring_payment_reminders`, [admin])).every((r) => r.by_admin)).toBe(true)

    await setPay(id, '2027-03-02', 'paid')
    await expect(remind(id, '2027-03-02', 'copy')).rejects.toThrow(/already_paid/)
    await expect(remind(id, '2027-03-03', 'copy')).rejects.toThrow(/not_an_occurrence/)
    await expect(remind(id, '2027-03-09', 'email')).rejects.toThrow(/invalid_channel/)
    const free = await recurring(c, '2027-03-03', '16:00', '17:00', 0, 'Academy')
    await expect(remind(free, '2027-03-03', 'copy')).rejects.toThrow(/no_charge/)

    const customer = await db.user()
    await expect(db.as('authenticated', customer, `select public.admin_recurring_reminder($1, '2027-03-09', 'copy', true)`, [id])).rejects.toThrow(/forbidden/)
    expect(await db.as('authenticated', customer, `select * from public.recurring_payment_reminders`)).toEqual([])
    await expect(asAdmin(`insert into public.recurring_payment_reminders (recurring_id, occurrence_date, channel) values ($1, '2027-03-09', 'sms')`, [id])).rejects.toThrow(/permission denied/)
  })
})
