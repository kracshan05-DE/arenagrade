// supabase/data/06_weekly_blocks_and_closing_time.sql, run exactly as written.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { TestDb } from './helpers'

const SCRIPT = readFileSync('supabase/data/06_weekly_blocks_and_closing_time.sql', 'utf8')
const SM = '8c39b8ff-8ae5-4c14-89f7-d74af6b05be7'
const SOLO = '4bf89292-9b99-4032-af1e-8e0eb64ec2ce'

let db: TestDb
let admin: string
beforeEach(async () => { db = await TestDb.create(); admin = await db.user({ role: 'super_admin' }) })
afterEach(async () => { await db.close() })

async function courts() {
  // The script was written on 28 Dec 2026; pin "today" there so the fixed dates below stay in the future.
  await db.su.query(`create or replace function public.colombo_now() returns timestamp language sql stable set search_path = '' as $$ select timestamp '2026-12-28 12:00' $$`)
  await db.su.query(`insert into public.courts (id, name, has_half_court, half_court_cutoff, operating_start, operating_end, slot_duration_hrs, max_consecutive_slots, is_active)
    values ($1, 'St. Mary''s Basketball Arena by ArenaGrade', true, '14:00', '07:00', '23:00', 1, 2, true),
           ($2, 'The Solo Court', false, null, '05:00', '22:00', 1, 2, true)`, [SM, SOLO])
  for (const [c, t, p] of [[SM, 'full_court', 6000], [SM, 'half_a', 3000], [SM, 'half_b', 3000], [SOLO, 'full_court', 2500]] as const) {
    await db.su.query(`insert into public.court_pricing (court_id, tier_name, time_from, time_to, price_lkr, applies_to)
      values ($1, 'Standard', '00:00', '00:00', $2, $3)`, [c, p, t])
  }
  // Slots from 29 Dec 2026 (before the start date) to 9 Jan 2027.
  for (const c of [SM, SOLO]) await db.as('authenticated', admin, `select public.admin_generate_court_slots($1, '2026-12-29', '2027-01-09')`, [c])
}
const day = async (court: string, d: string, type = 'full_court') => Object.fromEntries((await db.su.query(
  `select to_char(start_time, 'HH24') h, status::text st from public.slots where court_id = $1 and slot_date = $2 and court_type = $3 order by start_time`,
  [court, d, type])).rows.map((r) => [r.h, r.st]))
const blockedHours = (d: Record<string, string>) => Object.entries(d).filter(([, s]) => s === 'blocked').map(([h]) => +h)

describe('weekly blocks and 10 PM closing script', () => {
  it('blocks exactly the schedule from 1 Jan, closes St. Mary\'s at 10 PM, and is safe to re-run', async () => {
    await courts()
    // A booked 10 PM slot must be kept (and reported), not deleted.
    await db.su.query(`update public.slots set status = 'booked' where court_id = $1 and slot_date = '2027-01-08' and start_time = '22:00' and court_type = 'full_court'`, [SM])

    const res = (await db.su.query(SCRIPT) as unknown as { rows: Record<string, unknown>[] }[]).at(-1)!.rows
    expect(res.filter((r) => r.step === 'weekly block')).toHaveLength(14)
    expect(res.find((r) => r.step === 'CHECK: 10 PM slot kept')).toMatchObject({ name: 'booked', day: '2027-01-08' })
    expect((await db.su.query(`select operating_end::text e from public.courts where id = $1`, [SM])).rows[0].e).toBe('22:00:00')
    expect((await db.su.query(`select count(*)::int n from public.slots where court_id = $1 and start_time >= '22:00' and status = 'available'`, [SM])).rows[0].n).toBe(0)

    // Sunday 3 Jan: Bathiya 11-13, Serpents 16-18, Panthers 18-19.
    expect(blockedHours(await day(SM, '2027-01-03'))).toEqual([11, 12, 16, 17, 18])
    // Monday 4 Jan: St. Mary's 16-19, Solo 17-19.
    expect(blockedHours(await day(SM, '2027-01-04'))).toEqual([16, 17, 18])
    expect(blockedHours(await day(SOLO, '2027-01-04'))).toEqual([17, 18])
    // Tuesday 5 Jan: IIMPACT 16-17 then WSO2 17-20. Thursday 7 Jan the same.
    expect(blockedHours(await day(SM, '2027-01-05'))).toEqual([16, 17, 18, 19])
    expect(blockedHours(await day(SM, '2027-01-07'))).toEqual([16, 17, 18, 19])
    // Wednesday 6 Jan: St. Mary's 18-20, Solo 17-19. Friday 8 Jan: St. Mary's 16-21, Solo 17-19.
    expect(blockedHours(await day(SM, '2027-01-06'))).toEqual([18, 19])
    expect(blockedHours(await day(SOLO, '2027-01-06'))).toEqual([17, 18])
    expect(blockedHours(await day(SM, '2027-01-08'))).toEqual([16, 17, 18, 19, 20])
    // Saturday 2 Jan and 9 Jan: Gratien 18-20.
    expect(blockedHours(await day(SM, '2027-01-02'))).toEqual([18, 19])
    // Before 1 Jan nothing changes (Monday 28 Dec is not in range; Tuesday 29 Dec is).
    expect(blockedHours(await day(SM, '2026-12-29'))).toEqual([])
    // Half courts are left 'available' in the table but cannot be held while the full court is blocked.
    const customer = await db.user({ phoneVerified: true })
    const halfA = (await db.su.query(`select id from public.slots where court_id = $1 and slot_date = '2027-01-03' and start_time = '11:00' and court_type = 'half_a'`, [SM])).rows[0].id
    await expect(db.hold(customer, halfA)).rejects.toThrow(/slot_unavailable|slot_conflict/)

    // Re-running adds nothing and changes nothing.
    const again = (await db.su.query(SCRIPT) as unknown as { rows: Record<string, unknown>[] }[]).at(-1)!.rows
    expect((await db.su.query(`select count(*)::int n from public.recurring_bookings`)).rows[0].n).toBe(14)
    expect(again.filter((r) => r.step === 'weekly block').every((r) => r.created === 0 && r.converted === 0)).toBe(true)
  })

  it('the nightly job blocks the schedule on new days; a paused entry is skipped', async () => {
    await courts()
    await db.su.query(SCRIPT)
    await db.su.query(`update public.recurring_bookings set is_active = false where company_name = 'Gratien'`)
    await db.su.query(`select public.extend_slot_horizon(60)`)
    const dates = (await db.su.query(`select max(slot_date)::text d from public.slots where court_id = $1`, [SM])).rows[0].d as string
    expect(dates > '2027-01-09').toBe(true)
    // Monday 11 Jan was created by the nightly job: blocked 16-19. Saturday 16 Jan: Gratien paused, so free.
    expect(blockedHours(await day(SM, '2027-01-11'))).toEqual([16, 17, 18])
    expect(blockedHours(await day(SM, '2027-01-16'))).toEqual([])
    // St. Mary's new days end at 10 PM.
    expect(Math.max(...Object.keys(await day(SM, '2027-01-11')).map(Number))).toBe(21)
  })
})
