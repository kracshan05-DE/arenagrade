// Migration 1400: the nightly job keeps every active court's slots open 60 days ahead.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDb, colomboDate } from './helpers'

let db: TestDb
let admin: string
beforeEach(async () => { db = await TestDb.create(); admin = await db.user({ role: 'super_admin' }) })
afterEach(async () => { await db.close() })

async function court(name: string, opts: { half?: boolean; priced?: boolean; active?: boolean } = {}) {
  const id = (await db.su.query(
    `insert into public.courts (name, has_half_court, half_court_cutoff, operating_start, operating_end, slot_duration_hrs, max_consecutive_slots, is_active)
     values ($1, $2, '14:00', '07:00', '10:00', 1, 2, $3) returning id`, [name, opts.half ?? false, opts.active ?? true])).rows[0].id as string
  if (opts.priced ?? true) {
    for (const [t, p] of [['full_court', 2500], ['half_a', 1250], ['half_b', 1250]] as const) {
      await db.su.query(`insert into public.court_pricing (court_id, tier_name, time_from, time_to, price_lkr, applies_to)
        values ($1, 'Standard', '00:00', '00:00', $2, $3)`, [id, p, t])
    }
  }
  return id
}
const extend = (days = 60) => db.su.query(`select public.extend_slot_horizon($1) as r`, [days]).then((x) => x.rows[0].r)
const lastDate = async (c: string) => (await db.su.query(`select max(slot_date)::text d, count(distinct slot_date)::int n from public.slots where court_id = $1`, [c])).rows[0]

describe('automatic slot generation', () => {
  it('extends a court from its last slot date to 60 days ahead, then does nothing until tomorrow', async () => {
    const c = await court('The Solo Court')
    await db.as('authenticated', admin, `select public.admin_generate_court_slots($1, $2::date, $3::date)`, [c, colomboDate(0), colomboDate(10)])
    const r = await extend()
    expect(r.courts[0]).toMatchObject({ court: 'The Solo Court', status: 'extended', from: colomboDate(11), to: colomboDate(60), created: 50 * 3 })
    expect(await lastDate(c)).toEqual({ d: colomboDate(60), n: 61 })
    const again = await extend()
    expect(again.courts[0]).toMatchObject({ status: 'up_to_date' })
    expect(await lastDate(c)).toEqual({ d: colomboDate(60), n: 61 })
  })

  it('never refills a day an admin removed, and never touches existing bookings or blocks', async () => {
    const c = await court('Solo')
    await db.as('authenticated', admin, `select public.admin_generate_court_slots($1, $2::date, $3::date)`, [c, colomboDate(0), colomboDate(5)])
    await db.su.query(`delete from public.slots where court_id = $1 and slot_date = $2`, [c, colomboDate(3)]) // closure day
    await db.su.query(`update public.slots set status = 'blocked' where court_id = $1 and slot_date = $2`, [c, colomboDate(4)])
    await extend(10)
    const days = (await db.su.query(`select slot_date::text d, string_agg(status::text, ',' order by start_time) st from public.slots
      where court_id = $1 group by slot_date order by slot_date`, [c])).rows
    expect(days.map((x) => x.d)).not.toContain(colomboDate(3))
    expect(days.find((x) => x.d === colomboDate(4))!.st).toBe('blocked,blocked,blocked')
    expect(days.at(-1)!.d).toBe(colomboDate(10))
  })

  it('blocks active recurring sessions on the new dates in the same run', async () => {
    const c = await court("St Mary's", { half: true })
    await db.as('authenticated', admin, `select public.admin_generate_court_slots($1, $2::date, $3::date)`, [c, colomboDate(0), colomboDate(1)])
    const dow = new Date(`${colomboDate(5)}T00:00:00Z`).getUTCDay()
    await db.su.query(`insert into public.recurring_bookings (court_id, company_name, day_of_week, start_time, end_time, court_type, price_lkr, date_from, date_to)
      values ($1, 'IIMPACT Academy', $2, '08:00', '10:00', 'full_court', 0, $3, $4)`, [c, dow, colomboDate(0), colomboDate(90)])
    await extend(20)
    const sessions = (await db.su.query(`select slot_date::text d, to_char(start_time, 'HH24:MI') s, status::text st from public.slots
      where court_id = $1 and court_type = 'full_court' and extract(dow from slot_date) = $2 order by slot_date, start_time`, [c, dow])).rows
    expect(sessions.length).toBeGreaterThan(0)
    for (const x of sessions) expect(`${x.s} ${x.st}`).toBe(x.s === '07:00' ? '07:00 available' : `${x.s} blocked`)
  })

  it('a court with no price is skipped and logged; other courts still get their slots; inactive courts are left alone', async () => {
    const broken = await court('No price', { priced: false })
    const ok = await court('Solo')
    const off = await court('Closed court', { active: false })
    const r = await extend(5)
    expect(r.courts.find((x: { court: string }) => x.court === 'No price')).toMatchObject({ status: 'failed' })
    expect((await lastDate(ok)).d).toBe(colomboDate(5))
    expect((await lastDate(broken)).n).toBe(0)
    expect((await lastDate(off)).n).toBe(0)
    const ev = (await db.su.query(`select severity, requires_action from public.app_events where event = 'slot_extension_failed'`)).rows
    expect(ev).toEqual([{ severity: 'error', requires_action: true }])
  })

  it('cannot be run by signed-in users, admins included', async () => {
    await expect(db.as('authenticated', admin, `select public.extend_slot_horizon(60)`)).rejects.toThrow(/permission denied/)
  })
})
