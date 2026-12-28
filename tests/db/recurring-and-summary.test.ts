// Migration 1300: recurring bookings block every overlapping slot, and the
// read-only figures behind the 11 PM daily summary email.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDb, colomboDate } from './helpers'

let db: TestDb
let admin: string
beforeEach(async () => { db = await TestDb.create(); admin = await db.user({ role: 'super_admin' }) })
afterEach(async () => { await db.close() })

/** St. Mary's on the 1-hour grid (as in production after migration 1200). */
async function court(name = "St Mary's") {
  const id = (await db.su.query(
    `insert into public.courts (name, has_half_court, half_court_cutoff, operating_start, operating_end, slot_duration_hrs, max_consecutive_slots, is_active)
     values ($1, true, '14:00', '07:00', '23:00', 1, 2, true) returning id`, [name])).rows[0].id as string
  for (const [t, p] of [['full_court', 6000], ['half_a', 3000], ['half_b', 3000]] as const) {
    await db.su.query(`insert into public.court_pricing (court_id, tier_name, time_from, time_to, price_lkr, applies_to)
      values ($1, 'Standard', '00:00', '00:00', $2, $3)`, [id, p, t])
  }
  return id
}
const dow = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay()
const gen = (c: string, d: string) => db.as('authenticated', admin, `select public.admin_generate_court_slots($1, $2::date, $2::date)`, [c, d])
const status = async (c: string, d: string, type = 'full_court') =>
  Object.fromEntries((await db.su.query(`select to_char(start_time, 'HH24:MI') s, status::text st from public.slots
    where court_id = $1 and slot_date = $2 and court_type = $3 order by start_time`, [c, d, type])).rows.map((r) => [r.s, r.st]))

describe('recurring bookings on the 1-hour grid', () => {
  it('a 2-hour weekly session blocks both hours, so customers cannot book inside it', async () => {
    const c = await court()
    const d = colomboDate(3)
    await gen(c, d)
    const rec = await db.su.query(`insert into public.recurring_bookings (court_id, company_name, day_of_week, start_time, end_time, court_type, price_lkr, date_from, date_to)
      values ($1, 'IIMPACT Academy', $2, '17:00', '19:00', 'full_court', 0, $3, $3) returning id`, [c, dow(d), d])
    const r = (await db.as<{ r: Record<string, unknown> }>('authenticated', admin, `select public.admin_generate_recurring_slots($1) as r`, [rec.rows[0].id]))[0].r
    expect(r).toMatchObject({ created: 0, converted: 2, already_blocked: 0, conflict_dates: [] })
    const st = await status(c, d)
    expect([st['16:00'], st['17:00'], st['18:00'], st['19:00']]).toEqual(['available', 'blocked', 'blocked', 'available'])

    // A customer can no longer hold 18:00, and half courts in that period are refused too.
    const customer = await db.user({ phoneVerified: true })
    const id18 = (await db.su.query(`select id from public.slots where court_id = $1 and slot_date = $2 and start_time = '18:00' and court_type = 'full_court'`, [c, d])).rows[0].id
    await expect(db.hold(customer, id18)).rejects.toThrow(/slot_unavailable|slot_conflict/)

    // Running it again changes nothing.
    const again = (await db.as<{ r: Record<string, unknown> }>('authenticated', admin, `select public.admin_generate_recurring_slots($1) as r`, [rec.rows[0].id]))[0].r
    expect(again).toMatchObject({ created: 0, converted: 0, already_blocked: 2 })
  })

  it('blocks a day when its slots are generated later, and reports a booked hour as a conflict', async () => {
    const c = await court()
    const empty = colomboDate(4)
    const rec = await db.su.query(`insert into public.recurring_bookings (court_id, company_name, day_of_week, start_time, end_time, court_type, price_lkr, date_from, date_to)
      values ($1, 'Club', $2, '17:00', '19:00', 'full_court', 0, $3, $3) returning id`, [c, dow(empty), empty])
    const r = (await db.as<{ r: Record<string, unknown> }>('authenticated', admin, `select public.admin_generate_recurring_slots($1) as r`, [rec.rows[0].id]))[0].r
    // No slots exist yet: nothing to block now. Generating the day applies it (migration 1500).
    expect(r).toMatchObject({ created: 0, converted: 0 })
    await gen(c, empty)
    expect((await status(c, empty))['17:00']).toBe('blocked')
    expect((await status(c, empty))['18:00']).toBe('blocked')

    const d = colomboDate(5)
    await gen(c, d)
    await db.su.query(`update public.slots set status = 'booked' where court_id = $1 and slot_date = $2 and start_time = '18:00' and court_type = 'full_court'`, [c, d])
    const rec2 = await db.su.query(`insert into public.recurring_bookings (court_id, company_name, day_of_week, start_time, end_time, court_type, price_lkr, date_from, date_to)
      values ($1, 'Club', $2, '17:00', '19:00', 'full_court', 0, $3, $3) returning id`, [c, dow(d), d])
    const r2 = (await db.as<{ r: Record<string, unknown> }>('authenticated', admin, `select public.admin_generate_recurring_slots($1) as r`, [rec2.rows[0].id]))[0].r
    expect(r2).toMatchObject({ converted: 0, conflict_dates: [d] })
    expect((await status(c, d))['17:00']).toBe('available')
  })
})

describe('daily summary figures', () => {
  it('counts played bookings, hours, revenue and cancellations per court, excluding test bookings', async () => {
    const c = await court()
    const solo = await court('Solo')
    const d = colomboDate(1)
    await gen(c, d); await gen(solo, d)
    const customer = await db.user()
    await db.su.query(`update public.profiles set full_name = 'Kamal Perera' where id = $1`, [customer])
    const slot = async (cid: string, s: string, t = 'full_court') =>
      (await db.su.query(`select id from public.slots where court_id = $1 and slot_date = $2 and start_time = $3 and court_type = $4`, [cid, d, s, t])).rows[0].id as string
    const book = async (cid: string, ids: string[], total: number, st = 'confirmed', cancelledAt: string | null = null) => {
      for (const id of ids) await db.su.query(`update public.slots set status = $2 where id = $1`, [id, st === 'cancelled' ? 'available' : 'booked'])
      const b = (await db.su.query(`insert into public.bookings (user_id, slot_id, court_id, status, total_lkr, cancelled_at)
        values ($1, $2, $3, $4::varchar, $5, $6::timestamptz) returning id`, [customer, ids[0], cid, st, total, cancelledAt])).rows[0].id
      for (const id of ids) await db.su.query(`insert into public.booking_slots (booking_id, slot_id) values ($1, $2) on conflict do nothing`, [b, id])
      return b as string
    }
    await book(c, [await slot(c, '17:00'), await slot(c, '18:00')], 12000)          // 2 h full court
    await book(c, [await slot(c, '09:00', 'half_a')], 3000)                          // 1 h half court
    await book(solo, [await slot(solo, '20:00')], 6000)
    const prev = (await db.su.query(`select ($1::date - 1)::text d`, [d])).rows[0].d
    await book(c, [await slot(c, '20:00')], 6000, 'cancelled', `${prev}T23:30:00+05:30`) // inside this report's window
    await book(c, [await slot(c, '22:00')], 6000, 'cancelled', `${d}T23:30:00+05:30`)    // after 23:00: next report
    // Admin test bookings (simulator and PayHere sandbox) are not real business.
    for (const [start, env] of [['21:00', 'test'], ['19:00', 'sandbox']]) {
      const t = await book(c, [await slot(c, start)], 6000)
      await db.su.query(`insert into public.payment_attempts (order_id, user_id, slot_id, slot_ids, court_id, amount_lkr, provider, environment, hold_expires_at, status, booking_id)
        values ($4, $1, (select slot_id from public.bookings where id = $2), array[(select slot_id from public.bookings where id = $2)], $3, 6000, 'payhere', $5, now(), 'succeeded', $2)`,
        [customer, t, c, `T-${env}`, env])
    }

    const r = (await db.su.query(`select public.report_day_schedule($1::date) as r`, [d])).rows[0].r
    expect(r.played).toEqual({ bookings: 3, hours: 4, revenue_lkr: 21000, full_court_bookings: 2, half_court_bookings: 1 })
    const sm = r.by_court.find((x: { court: string }) => x.court === "St Mary's")
    expect(sm).toMatchObject({ bookings: 2, hours: 3, revenue_lkr: 15000, used_hours: 2.5, bookable_hours: 16 })
    expect(r.schedule.map((s: { start: string; customer: string }) => `${s.start} ${s.customer}`)).toEqual(['09:00 Kamal Perera', '17:00 Kamal Perera', '20:00 Kamal Perera'])
    expect(r.cancelled).toEqual({ for_this_day: 2, cancelled_today: 1, cancelled_value_lkr: 6000 })
    expect(r.slot_horizon.map((h: { days_left: number }) => h.days_left)).toEqual([0, 0])
  })

  it('handles a day with no bookings, and is not callable by signed-in users', async () => {
    await court()
    const r = (await db.su.query(`select public.report_day_schedule($1::date) as r`, [colomboDate(2)])).rows[0].r
    expect(r.played).toEqual({ bookings: 0, hours: 0, revenue_lkr: 0, full_court_bookings: 0, half_court_bookings: 0 })
    expect(r.schedule).toEqual([])
    await expect(db.as('authenticated', admin, `select public.report_day_schedule(current_date)`)).rejects.toThrow(/permission denied/)
  })
})
