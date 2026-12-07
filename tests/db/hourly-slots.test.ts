// Migration 1200: 1-hour bookings, half courts before the cut-off on any day,
// the generator's overlap guard and admin_rebuild_court_slots().
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDb, colomboDate } from './helpers'

let db: TestDb
let admin: string
beforeEach(async () => { db = await TestDb.create(); admin = await db.user({ role: 'super_admin' }) })
afterEach(async () => { await db.close() })

function nextDate(days: number[]) {
  for (let i = 1; i <= 14; i++) {
    const d = colomboDate(i)
    const dow = new Date(`${d}T00:00:00Z`).getUTCDay() || 7
    if (days.includes(dow)) return d
  }
  throw new Error('no date found')
}

/** St. Mary's as it is configured today: 2-hour slots 07:00–23:00, halves before 14:00. */
async function stMarys(hours = 2, maxConsecutive = 1, weekendRule = false) {
  const id = (await db.su.query(
    `insert into public.courts (name, has_half_court, half_court_cutoff, operating_start, operating_end, slot_duration_hrs, max_consecutive_slots, is_active, weekend_full_court_only)
     values ('St Mary''s', true, '14:00', '07:00', '23:00', $1, $2, true, $3) returning id`, [hours, maxConsecutive, weekendRule])).rows[0].id as string
  for (const [t, p] of [['full_court', 6000], ['half_a', 3000], ['half_b', 3000]] as const) {
    await db.su.query(`insert into public.court_pricing (court_id, tier_name, time_from, time_to, price_lkr, applies_to)
      values ($1, 'Standard', '00:00', '00:00', $2, $3)`, [id, p, t])
  }
  return id
}
const gen = (court: string, from: string, to = from) =>
  db.as<{ r: Record<string, number> }>('authenticated', admin, `select public.admin_generate_court_slots($1, $2::date, $3::date) as r`, [court, from, to]).then((r) => r[0].r)
const rebuild = (uid: string, court: string, from: string, to = from) =>
  db.as<{ r: Record<string, number> }>('authenticated', uid, `select public.admin_rebuild_court_slots($1, $2::date, $3::date) as r`, [court, from, to]).then((r) => r[0].r)
const slots = async (court: string, d: string, type = 'full_court') =>
  (await db.su.query(`select start_time::text s, end_time::text e, status::text st, price_lkr::float p from public.slots
    where court_id = $1 and slot_date = $2 and court_type = $3 order by start_time`, [court, d, type])).rows as { s: string; e: string; st: string; p: number }[]
const setHourly = (court: string) =>
  db.su.query(`update public.courts set slot_duration_hrs = 1, max_consecutive_slots = 2 where id = $1`, [court])

describe('half courts before 2 PM on every day', () => {
  it('a Saturday gets half courts for every slot starting before 14:00, and full court only after', async () => {
    const court = await stMarys(1, 2)
    const sat = nextDate([6])
    await gen(court, sat)
    const halves = await slots(court, sat, 'half_a')
    expect(halves.map((h) => h.s)).toEqual(['07:00:00', '08:00:00', '09:00:00', '10:00:00', '11:00:00', '12:00:00', '13:00:00'])
    expect(halves.at(-1)!.e).toBe('14:00:00')
    expect(await slots(court, sat, 'half_b')).toHaveLength(7)
    expect(await slots(court, sat)).toHaveLength(16) // 07:00–23:00, 1-hour full-court slots
  })

  it('a half-court hold at or after the cut-off is still refused', async () => {
    const court = await stMarys(1, 2)
    const d = nextDate([7])
    const late = await db.slot(court, d, '14:00', '15:00', 'half_a')
    const customer = await db.user({ phoneVerified: true })
    await expect(db.hold(customer, late)).rejects.toThrow(/half_court_after_cutoff/)
  })
})

describe('1-hour slots and the 2-hour limit', () => {
  it('each 1-hour slot costs the hourly price, and two in a row can be held as one booking but not three', async () => {
    const court = await stMarys(1, 2)
    const d = nextDate([3])
    await gen(court, d)
    const full = await slots(court, d)
    expect(full[0]).toMatchObject({ s: '07:00:00', e: '08:00:00', p: 6000 })
    const ids = (await db.su.query(`select id from public.slots where court_id = $1 and slot_date = $2 and court_type = 'full_court'
      and start_time in ('09:00', '10:00', '11:00') order by start_time`, [court, d])).rows.map((r) => r.id as string)
    const customer = await db.user({ phoneVerified: true })
    const hold = (list: string[]) => db.as('authenticated', customer, `select public.hold_slots($1::uuid[])`, [list])
    await expect(hold(ids)).rejects.toThrow(/too_many_consecutive_slots/)
    await hold(ids.slice(0, 2))
    expect((await slots(court, d)).filter((s) => s.st === 'locked').map((s) => s.s)).toEqual(['09:00:00', '10:00:00'])
  })
})

describe('2-hour half-court bookings (court page "Half court A/B" choice)', () => {
  it('half court A for 2 hours blocks the full court for both hours, leaves half B free, and cannot run past the cut-off', async () => {
    const court = await stMarys(1, 2)
    const d = nextDate([2])
    await gen(court, d)
    const id = async (start: string, type: string) => (await db.su.query(`select id from public.slots where court_id = $1 and slot_date = $2
      and start_time = $3 and court_type = $4`, [court, d, start, type])).rows[0]?.id as string | undefined
    const a = await db.user({ phoneVerified: true }), b = await db.user({ phoneVerified: true }), c = await db.user({ phoneVerified: true })
    const hold = (uid: string, list: (string | undefined)[]) => db.as('authenticated', uid, `select public.hold_slots($1::uuid[])`, [list])

    await hold(a, [await id('09:00', 'half_a'), await id('10:00', 'half_a')])
    await expect(hold(b, [await id('10:00', 'full_court')])).rejects.toThrow(/slot_unavailable|slot_conflict/)
    await expect(hold(b, [await id('09:00', 'half_a')])).rejects.toThrow(/slot_unavailable|slot_conflict/)
    await hold(b, [await id('09:00', 'half_b'), await id('10:00', 'half_b')])
    await hold(c, [await id('11:00', 'full_court'), await id('12:00', 'full_court')])
    // No half-court slot exists from 14:00, so 13:00-15:00 half court cannot be selected at all.
    expect(await id('14:00', 'half_a')).toBeUndefined()
  })
})

describe('the generator never builds two overlapping grids', () => {
  it('switching a court to 1-hour slots and generating again adds nothing where 2-hour slots exist', async () => {
    const court = await stMarys(2, 1)
    const d = nextDate([3])
    await gen(court, d)
    await setHourly(court)
    const r = await gen(court, d)
    expect(r.created).toBe(0)
    expect(r.skipped_overlap).toBe(16)
    expect((await slots(court, d)).every((s) => s.e !== s.s && ['07:00:00', '09:00:00', '11:00:00', '13:00:00', '15:00:00', '17:00:00', '19:00:00', '21:00:00'].includes(s.s))).toBe(true)
  })
})

describe('rebuilding a court’s upcoming slots', () => {
  it('replaces free 2-hour slots with 1-hour ones and keeps booked, held and blocked periods untouched', async () => {
    const court = await stMarys(2, 1)
    const d = nextDate([6]) // a Saturday: halves before 14:00 under the new rule
    await gen(court, d)
    const at = async (start: string, type = 'full_court') =>
      (await db.su.query(`select id from public.slots where court_id = $1 and slot_date = $2 and start_time = $3 and court_type = $4`, [court, d, start, type])).rows[0].id as string

    const customer = await db.user({ phoneVerified: true })
    const booked = await at('09:00')
    await db.su.query(`update public.slots set status = 'booked' where id = $1`, [booked])
    await db.su.query(`insert into public.bookings (user_id, slot_id, court_id, status, total_lkr) values ($1, $2, $3, 'confirmed', 12000)`, [customer, booked, court])
    await db.hold(customer, await at('15:00'))
    await db.su.query(`update public.slots set status = 'blocked' where id = $1`, [await at('19:00')])
    // A free slot with payment history (an abandoned checkout) must survive too.
    const abandoned = await at('21:00')
    await db.su.query(`insert into public.payment_attempts (user_id, slot_id, slot_ids, court_id, amount_lkr, order_id, provider, environment, status, hold_expires_at)
      values ($1, $2, array[$2]::uuid[], $3, 12000, 'ORD-1', 'payhere', 'live', 'failed', now())`, [customer, abandoned, court])

    await setHourly(court)
    const r = await rebuild(admin, court, d)

    const full = await slots(court, d)
    // Kept 2-hour periods: 09–11 booked, 15–17 held, 19–21 blocked, 21–23 free but with payment history.
    const twoHour = full.filter((s) => s.s.slice(0, 2) !== s.e.slice(0, 2) && Number(s.e.slice(0, 2)) - Number(s.s.slice(0, 2)) === 2)
    expect(twoHour.map((s) => `${s.s.slice(0, 5)} ${s.st}`)).toEqual(
      ['09:00 booked', '15:00 locked', '19:00 blocked', '21:00 available'])
    // Every other hour is now a 1-hour slot.
    const oneHour = full.filter((s) => !twoHour.includes(s)).map((s) => s.s.slice(0, 5))
    expect(oneHour).toEqual(['07:00', '08:00', '11:00', '12:00', '13:00', '14:00', '17:00', '18:00'])
    // Saturday halves before 14:00, outside kept periods (the booked full court at 09–11 keeps its own old halves).
    expect((await slots(court, d, 'half_a')).filter((h) => h.e.slice(0, 2) !== '11' || h.s !== '09:00:00').map((h) => h.s.slice(0, 5)))
      .toEqual(['07:00', '08:00', '11:00', '12:00', '13:00'])
    expect(r).toMatchObject({ kept_booked_held_blocked: 3 })
    expect(r.removed).toBeGreaterThan(0)
    expect((await db.su.query(`select count(*)::int n from public.audit_log where action = 'slots.rebuild'`)).rows[0].n).toBe(1)
  })

  it('only an admin can rebuild, never for past dates or more than 120 days at once', async () => {
    const court = await stMarys(1, 2)
    const customer = await db.user()
    await expect(rebuild(customer, court, colomboDate(2))).rejects.toThrow(/forbidden/)
    await expect(rebuild(admin, court, colomboDate(-1))).rejects.toThrow(/date_in_past/)
    await expect(rebuild(admin, court, colomboDate(1), colomboDate(130))).rejects.toThrow(/invalid_date_range/)
    await expect(db.as('anon', null, `select public.admin_rebuild_court_slots($1, current_date + 1, current_date + 1)`, [court]))
      .rejects.toThrow(/permission denied/)
  })
})
