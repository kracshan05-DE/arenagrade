'use client'

// Month calendar that enables only dates with at least one bookable slot.
// Loads one month of the court's slots at a time (paged, since the API
// returns at most 1000 rows per request).

import { useEffect, useMemo, useRef, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { bookableDates, type SlotLite } from '@/lib/availability'

const pad = (n: number) => String(n).padStart(2, '0')
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m + 1)}-${pad(d)}`
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const PAGE = 1000

async function loadMonth(courtId: string, from: string, to: string) {
  const rows: SlotLite[] = []
  for (let offset = 0; offset < 20 * PAGE; offset += PAGE) {
    const { data, error } = await supabase.from('slots')
      .select('id, slot_date, start_time, end_time, court_type, status, price_lkr, lock_expires_at')
      .eq('court_id', courtId).gte('slot_date', from).lte('slot_date', to)
      .order('slot_date').order('start_time').order('id')
      .range(offset, offset + PAGE - 1)
    if (error) throw error
    rows.push(...((data ?? []) as SlotLite[]))
    if (!data || data.length < PAGE) break
  }
  return rows
}

export default function AvailabilityCalendar({ courtId, value, today, onChange, refreshKey = 0 }: {
  courtId: string
  value: string
  today: string
  onChange: (day: string) => void
  /** Change to reload (for example after the clock moves on). */
  refreshKey?: number
}) {
  const [month, setMonth] = useState(() => ({ y: +value.slice(0, 4), m: +value.slice(5, 7) - 1 }))
  const [lastDay, setLastDay] = useState<string | null>(null)
  // Result of the last load, keyed by month, so a month that is still loading shows nothing stale.
  const [loaded, setLoaded] = useState<{ key: string; days: Set<string> | null; error: boolean } | null>(null)
  const monthKey = `${month.y}-${pad(month.m + 1)}`
  const open = loaded?.key === monthKey ? loaded.days : null
  const error = loaded?.key === monthKey && loaded.error
  const autoPicked = useRef(false)

  // Last date with slots: limits how far forward the calendar goes.
  useEffect(() => {
    supabase.from('slots').select('slot_date').eq('court_id', courtId).gte('slot_date', today)
      .order('slot_date', { ascending: false }).limit(1)
      .then(({ data }) => setLastDay(data?.[0]?.slot_date ?? today))
  }, [courtId, today])

  useEffect(() => {
    let cancelled = false
    const first = ymd(month.y, month.m, 1)
    const last = ymd(month.y, month.m, new Date(Date.UTC(month.y, month.m + 1, 0)).getUTCDate())
    loadMonth(courtId, first < today ? today : first, last)
      .then((rows) => {
        if (cancelled) return
        const days = bookableDates(rows, Date.now())
        setLoaded({ key: `${month.y}-${pad(month.m + 1)}`, days, error: false })
        // First visit: if the chosen day has nothing left, jump to the next open day.
        // If this month has none (for example a court that opens next month),
        // move to the month of the first free slot and pick there.
        if (!autoPicked.current) {
          if (days.has(value)) { autoPicked.current = true; return }
          const next = [...days].sort().find((d) => d >= value)
          if (next) { autoPicked.current = true; onChange(next); return }
          supabase.from('slots').select('slot_date').eq('court_id', courtId).gt('slot_date', last)
            .eq('status', 'available').order('slot_date').limit(1)
            .then(({ data }) => {
              const d = data?.[0]?.slot_date as string | undefined
              if (cancelled || !d) { autoPicked.current = true; return }
              setMonth({ y: +d.slice(0, 4), m: +d.slice(5, 7) - 1 }) // the next load picks the first open day there
            })
        }
      })
      .catch(() => { if (!cancelled) setLoaded({ key: `${month.y}-${pad(month.m + 1)}`, days: null, error: true }) })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [courtId, month.y, month.m, today, refreshKey])

  const cells = useMemo(() => {
    const daysIn = new Date(Date.UTC(month.y, month.m + 1, 0)).getUTCDate()
    const lead = (new Date(Date.UTC(month.y, month.m, 1)).getUTCDay() + 6) % 7 // Monday first
    return [...Array(lead).fill(null), ...Array.from({ length: daysIn }, (_, i) => ymd(month.y, month.m, i + 1))] as (string | null)[]
  }, [month])

  const monthLabel = new Date(Date.UTC(month.y, month.m, 1)).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })
  const canPrev = monthKey > today.slice(0, 7)
  const canNext = !!lastDay && monthKey < lastDay.slice(0, 7)
  const move = (delta: number) => setMonth(({ y, m }) => {
    const t = m + delta
    return { y: y + Math.floor(t / 12), m: ((t % 12) + 12) % 12 }
  })

  const navBtn: React.CSSProperties = { width: 36, height: 36, borderRadius: 10, border: '1px solid #CBD5E1', background: '#fff', color: '#0F172A', fontSize: 18, cursor: 'pointer', lineHeight: 1 }

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
        <button type="button" className="ag-tap" onClick={() => move(-1)} disabled={!canPrev} aria-label="Previous month"
          style={{ ...navBtn, opacity: canPrev ? 1 : 0.35, cursor: canPrev ? 'pointer' : 'default' }}>‹</button>
        <h3 aria-live="polite" style={{ margin: 0, fontSize: 15, fontWeight: 700, color: '#0F172A' }}>{monthLabel}</h3>
        <button type="button" className="ag-tap" onClick={() => move(1)} disabled={!canNext} aria-label="Next month"
          style={{ ...navBtn, opacity: canNext ? 1 : 0.35, cursor: canNext ? 'pointer' : 'default' }}>›</button>
      </div>
      <div role="group" aria-label={`Dates in ${monthLabel}`} style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 4 }}>
        {WEEKDAYS.map((d) => <div key={d} aria-hidden="true" style={{ textAlign: 'center', fontSize: 11, fontWeight: 600, color: '#64748B', padding: '2px 0' }}>{d}</div>)}
        {cells.map((day, i) => {
          if (!day) return <div key={`b${i}`} />
          const bookable = !!open?.has(day)
          const selected = day === value
          const past = day < today
          const label = new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })
          return (
            <button key={day} type="button" disabled={!bookable} aria-pressed={selected} data-day={day}
              aria-label={`${label}${bookable ? ', slots available' : past ? '' : ', no free slots'}`}
              onClick={() => onChange(day)}
              style={{
                height: 40, borderRadius: 10, fontSize: 14, fontWeight: bookable ? 700 : 400, cursor: bookable ? 'pointer' : 'default',
                border: selected ? '2px solid var(--ag-primary-deep)' : bookable ? '1px solid #6EE7B7' : '1px solid transparent',
                background: selected ? 'var(--ag-primary-deep)' : bookable ? '#ECFDF5' : 'transparent',
                color: selected ? '#fff' : bookable ? '#065F46' : '#94A3B8',
              }}>
              {+day.slice(8)}
            </button>
          )
        })}
      </div>
      <p role="status" style={{ fontSize: 12, color: error ? '#B91C1C' : '#64748B', margin: '10px 0 0', minHeight: 16 }}>
        {error ? 'Could not load availability. Please refresh the page.'
          : !open ? 'Checking availability…'
          : open.size === 0 ? 'No free slots this month.' : 'Highlighted dates have free slots. Times are Sri Lanka time.'}
      </p>
    </div>
  )
}
