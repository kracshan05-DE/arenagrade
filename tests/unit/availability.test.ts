import { describe, it, expect } from 'vitest'
import { bookableDates, effectiveStatus, indexByTime, runFrom, type SlotLite } from '@/lib/availability'
import { courtFacts } from '@/lib/courtInfo'

let n = 0
const slot = (date: string, start: string, type = 'full_court', status = 'available', extra: Partial<SlotLite> = {}): SlotLite => {
  const h = +start.slice(0, 2)
  return { id: `s${++n}`, slot_date: date, start_time: `${start}:00`, end_time: `${String(h + 1).padStart(2, '0')}:00:00`, court_type: type, status, price_lkr: type === 'full_court' ? 6000 : 3000, lock_expires_at: null, ...extra }
}
// 2026-12-10 06:00 Colombo
const NOW = Date.parse('2026-12-10T06:00:00+05:30')

describe('court page availability', () => {
  it('a booked half court makes the full court unavailable, and a booked full court both halves', () => {
    const s = [slot('2026-12-10', '09:00'), slot('2026-12-10', '09:00', 'half_a', 'booked'), slot('2026-12-10', '09:00', 'half_b'),
      slot('2026-12-10', '10:00', 'full_court', 'booked'), slot('2026-12-10', '10:00', 'half_a'), slot('2026-12-10', '10:00', 'half_b')]
    const ix = indexByTime(s)
    expect(s.map((x) => effectiveStatus(x, ix, NOW))).toEqual(['na', 'booked', 'available', 'booked', 'na', 'na'])
  })

  it('started slots and live holds are not bookable; expired holds are', () => {
    const s = [slot('2026-12-10', '05:00'), slot('2026-12-10', '08:00', 'full_court', 'locked', { lock_expires_at: '2026-12-10T00:20:00Z' }),
      slot('2026-12-10', '09:00', 'full_court', 'locked', { lock_expires_at: '2026-12-10T05:00:00Z' })]
    const ix = indexByTime(s)
    expect(s.map((x) => effectiveStatus(x, ix, NOW))).toEqual(['na', 'available', 'locked'])
  })

  it('highlights only dates with something bookable', () => {
    const s = [slot('2026-12-10', '05:00'), slot('2026-12-11', '09:00', 'full_court', 'booked'), slot('2026-12-12', '09:00', 'half_b'),
      slot('2026-12-13', '09:00', 'full_court', 'blocked')]
    expect([...bookableDates(s, NOW)]).toEqual(['2026-12-12'])
  })

  it('a 2-hour half-court run needs both hours free on that half', () => {
    const half = [slot('2026-12-10', '09:00', 'half_a'), slot('2026-12-10', '10:00', 'half_a'), slot('2026-12-10', '11:00', 'half_a')]
    const all = [...half, slot('2026-12-10', '11:00', 'full_court', 'booked')]
    const ix = indexByTime(all)
    expect(runFrom(half, 0, 2, ix, NOW)?.length).toBe(2)
    expect(runFrom(half, 1, 2, ix, NOW)).toBeNull() // 11:00 taken by a full-court booking
  })
})

describe('court prices shown to customers', () => {
  const pricing = [{ applies_to: 'full_court', price_lkr: 6000 }, { applies_to: 'half_a', price_lkr: 3000 }, { applies_to: 'half_b', price_lkr: 3000 }]
  it('a multi-hour court with halves lists both prices', () => {
    expect(courtFacts({ has_half_court: true, max_consecutive_slots: 2, half_court_cutoff: '14:00:00', court_pricing: pricing })).toEqual([
      'Full court LKR 6,000 per hour', 'Half court LKR 3,000 per hour (every day, before 2:00 PM)', 'Book 1 hour or up to 2 hours in a row'])
  })
  it('a court without halves shows one price', () => {
    expect(courtFacts({ has_half_court: false, max_consecutive_slots: 2, court_pricing: [{ applies_to: 'full_court', price_lkr: 2500 }] }))
      .toEqual(['LKR 2,500 per hour', 'Book 1 hour or up to 2 hours in a row'])
  })
})
