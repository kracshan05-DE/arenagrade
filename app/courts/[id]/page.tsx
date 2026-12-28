'use client'

import { useEffect, useState } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { supabase } from '@/lib/supabase'
import Navbar from '@/components/Navbar'
import { allowsMultiHour, COURT_TYPE_LABEL, courtFacts, isWeekend, lkr, time12 } from '@/lib/courtInfo'
import { effectiveStatus, hasStarted, indexByTime, runFrom as runOf, type SlotLite } from '@/lib/availability'
import AvailabilityCalendar from '@/components/AvailabilityCalendar'
import ArenaRules from '@/components/ArenaRules'
import { useBookingMode } from '@/lib/useBookingMode'
import BookingModeBanner from '@/components/BookingModeBanner'
import CourtGallery from '@/components/CourtGallery'
import Icon from '@/components/Icon'
import { isGoogleMapsUrl } from '@/lib/mapsUrl'

interface Court {
  id: string
  name: string
  has_half_court: boolean
  half_court_cutoff: string
  operating_start: string
  operating_end: string
  slot_duration_hrs: number
  max_consecutive_slots: number | null
  weekend_full_court_only?: boolean | null
  locations: { name: string; address: string | null; google_maps_url?: string | null } | null
  sport_types: { name: string }
  description?: string | null
  images?: string[] | null
  court_pricing: {
    tier_name: string
    time_from: string
    time_to: string
    price_lkr: number
    applies_to: string
  }[]
}

type Slot = SlotLite

export default function CourtPage() {
  const params = useParams()
  const router = useRouter()
  const courtId = params.id as string

  const [court, setCourt] = useState<Court | null>(null)
  const [slots, setSlots] = useState<Slot[]>([])
  const [selectedDate, setSelectedDate] = useState(() =>
    new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Colombo' }))
  // Multi-hour courts: chosen court (full / half A / half B), duration and start slot.
  const [courtType, setCourtType] = useState('full_court')
  const [hours, setHours] = useState(1)
  const booking = useBookingMode()
  const [selectedStart, setSelectedStart] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [slotsLoading, setSlotsLoading] = useState(false)
  // Holiday marked by an admin as full court only (weekends come from the court setting).
  const [holiday, setHoliday] = useState<{ reason: string | null } | null>(null)
  const [user, setUser] = useState<unknown>(null)

  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Colombo' })

  useEffect(() => {
    const loadCourt = async () => {
      // One retry: a brief network or token-refresh hiccup should not show
      // "Court not found" for a court that exists.
      for (let attempt = 0; attempt < 2; attempt++) {
        const { data, error } = await supabase
          .from('courts')
          .select(`*, locations(name, address, google_maps_url), sport_types(name), court_pricing(tier_name, time_from, time_to, price_lkr, applies_to)`)
          .eq('id', courtId)
          .maybeSingle()
        if (data) { setCourt(data); setLoadError(false); break }
        if (!error) break // no such court (or inactive)
        if (attempt === 1) setLoadError(true)
        else await new Promise((r) => setTimeout(r, 800))
      }
      setLoading(false)
    }
    loadCourt()
    supabase.auth.getUser().then(({ data: { user } }) => setUser(user))
  }, [courtId])

  useEffect(() => {
    if (!courtId || !selectedDate) return
    if (selectedDate < today) {
      setSelectedDate(today)
      return
    }
    const loadSlots = async () => {
      setSlotsLoading(true)
      setSelectedStart(null)
      const [{ data }, { data: fullOnly }] = await Promise.all([
        supabase.from('slots').select('id, slot_date, start_time, end_time, court_type, status, price_lkr, lock_expires_at')
          .eq('court_id', courtId).eq('slot_date', selectedDate).order('start_time'),
        supabase.from('full_court_only_dates').select('reason').eq('court_id', courtId).eq('day', selectedDate).maybeSingle(),
      ])
      setSlots((data ?? []) as Slot[])
      setHoliday(fullOnly ? { reason: fullOnly.reason } : null)
      setSlotsLoading(false)
    }
    loadSlots()
  }, [courtId, selectedDate, today])

  // Clock for display rules (re-rendered every 30s so started/expired slots update).
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])

  // Weekends (court setting) and admin-marked holidays are full court only.
  // Display only: the database refuses half-court holds on those days.
  const fullCourtOnlyDay = !!court?.has_half_court && (!!holiday || (!!court?.weekend_full_court_only && isWeekend(selectedDate)))

  // Slots that have already started are hidden: they can never be booked.
  const index = indexByTime(slots)
  const visible = slots.filter((s) => !hasStarted(s, now))
  const status = (s?: Slot) => (s ? effectiveStatus(s, index, now) : 'na')

  // Group the remaining slots by time for the one-hour view.
  const timeGroups: Record<string, Partial<Record<string, Slot>>> = {}
  visible.forEach((slot) => {
    const key = `${slot.start_time}-${slot.end_time}`
    timeGroups[key] = { ...(timeGroups[key] ?? {}), [slot.court_type]: slot }
  })

  const halfTypesOffered = !!court?.has_half_court && !fullCourtOnlyDay && visible.some((s) => s.court_type !== 'full_court')
  const typeChoices = halfTypesOffered ? ['full_court', 'half_a', 'half_b'] : ['full_court']
  const activeType = typeChoices.includes(courtType) ? courtType : 'full_court'

  const getSlotStyle = (st: string): React.CSSProperties => {
    switch (st) {
      case 'available': return { background: '#ECFDF5', border: '0.5px solid #6EE7B7', color: '#065F46' }
      case 'locked':   return { background: '#FFFBEB', border: '0.5px solid #FCD34D', color: '#92400E' }
      case 'booked':   return { background: '#F8FAFC', border: '0.5px solid #E2E8F0', color: '#475569' }
      default:         return { background: '#F1F5F9', border: '0.5px solid #CBD5E1', color: '#475569' }
    }
  }

  const getStatusLabel = (st: string) => {
    switch (st) {
      case 'available': return 'Available'
      case 'locked':   return 'Reserved'
      case 'booked':   return 'Booked'
      default:         return 'Not available'
    }
  }

  const goToBooking = (ids: string[]) => {
    const destination = ids.length > 1 ? `/booking/${ids[0]}?slots=${ids.join(',')}` : `/booking/${ids[0]}`
    router.push(user ? destination : `/auth?redirect=${encodeURIComponent(destination)}`)
  }

  const renderSlotCard = (slot: Slot | undefined, label: string) => {
    const st = status(slot)
    const style = getSlotStyle(st)
    const price = slot?.price_lkr
    return (
      <div style={{ ...style, borderRadius: '10px', padding: '10px', flex: '1 1 96px', minWidth: 0 }}>
        <p style={{ fontSize: '13px', fontWeight: '700', margin: '0 0 2px', color: '#0F172A' }}>{label}</p>
        <p style={{ fontSize: '12px', margin: '0 0 8px', color: '#475569' }}>{getStatusLabel(st)}</p>
        {price && st !== 'na' && st !== 'blocked' && (
          <p style={{ fontSize: '14px', fontWeight: '700', margin: '0 0 8px', color: st === 'available' ? 'var(--ag-primary)' : style.color }}>
            {lkr(price)}
          </p>
        )}
        {st === 'available' && slot && booking.canBook && (
          <button onClick={() => goToBooking([slot.id])} className="ag-tap"
            aria-label={`Book ${label}, ${time12(slot.start_time)} to ${time12(slot.end_time)}, ${lkr(slot.price_lkr)}`}
            style={{ width: '100%', background: 'var(--ag-primary)', color: '#fff', border: 'none', borderRadius: '8px', padding: '8px', fontSize: '14px', fontWeight: '700', cursor: 'pointer' }}>
            Book
          </button>
        )}
        {st === 'locked' && (
          <div style={{ width: '100%', background: '#FEF3C7', color: '#92400E', borderRadius: '6px', padding: '5px', fontSize: '11px', fontWeight: '600', textAlign: 'center' }}>In progress</div>
        )}
        {(st === 'booked' || st === 'na' || st === 'blocked') && (
          <div style={{ width: '100%', background: 'rgba(0,0,0,0.05)', color: '#475569', borderRadius: '6px', padding: '5px', fontSize: '11px', textAlign: 'center' }}>
            {st === 'booked' ? 'Booked' : 'Not available'}
          </div>
        )}
      </div>
    )
  }

  // ---------------------------------------------------------------------
  // Multi-hour courts: choose the court (full or a half), 1 or more hours,
  // then a start time. A longer booking is offered only when every hour is
  // free. The server re-checks everything when the hold is placed.
  // ---------------------------------------------------------------------
  const renderMultiHourSelector = () => {
    const hourly = visible.filter((s) => s.court_type === activeType).sort((a, b) => a.start_time.localeCompare(b.start_time))
    const runFrom = (i: number) => runOf(hourly, i, hours, index, now)
    const selIndex = hourly.findIndex((s) => s.id === selectedStart)
    const selection = selIndex >= 0 ? runFrom(selIndex) : null
    const total = selection?.reduce((sum, s) => sum + Number(s.price_lkr), 0) ?? 0
    const max = court?.max_consecutive_slots ?? 2
    const choice = (active: boolean): React.CSSProperties => ({
      flex: 1, minWidth: 0, background: active ? 'var(--ag-primary-deep)' : '#fff', color: active ? '#fff' : '#0F172A',
      border: `2px solid ${active ? 'var(--ag-primary-deep)' : '#CBD5E1'}`, borderRadius: '12px', padding: '10px', cursor: 'pointer', textAlign: 'left',
    })
    const firstPrice = (t: string) => {
      const p = visible.find((s) => s.court_type === t)?.price_lkr
      return p != null ? Number(p) : null
    }

    return (
      <div>
        {typeChoices.length > 1 && (
          <fieldset style={{ border: 'none', padding: 0, margin: '0 0 14px' }}>
            <legend style={{ fontSize: '14px', fontWeight: 700, color: '#0F172A', marginBottom: '8px' }}>Which court?</legend>
            <div role="radiogroup" aria-label="Court" style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              {typeChoices.map((t) => {
                const active = activeType === t
                const p = firstPrice(t)
                return (
                  <button key={t} role="radio" aria-checked={active} className="ag-tap" style={{ ...choice(active), flex: '1 1 120px' }}
                    onClick={() => { setCourtType(t); setSelectedStart(null) }}>
                    <span style={{ display: 'block', fontSize: '15px', fontWeight: 700 }}>{COURT_TYPE_LABEL[t]}</span>
                    {p !== null && <span style={{ display: 'block', fontSize: '13px', color: active ? 'var(--ag-accent)' : 'var(--ag-primary)', fontWeight: 700 }}>{lkr(p)} / hour</span>}
                  </button>
                )
              })}
            </div>
            <p style={{ fontSize: '12px', color: '#64748B', margin: '6px 0 0' }}>
              Half courts are offered for slots starting before {time12(court?.half_court_cutoff ?? '14:00:00')}.
            </p>
          </fieldset>
        )}

        <fieldset style={{ border: 'none', padding: 0, margin: '0 0 14px' }}>
          <legend style={{ fontSize: '14px', fontWeight: 700, color: '#0F172A', marginBottom: '8px' }}>How long do you want to play?</legend>
          <div role="radiogroup" aria-label="Booking length" style={{ display: 'flex', gap: '8px' }}>
            {Array.from({ length: max }, (_, k) => k + 1).map((h) => {
              const price = hourly[0] ? Number(hourly[0].price_lkr) * h : null
              const active = hours === h
              return (
                <button key={h} role="radio" aria-checked={active} className="ag-tap" style={choice(active)}
                  onClick={() => { setHours(h); setSelectedStart(null) }}>
                  <span style={{ display: 'block', fontSize: '15px', fontWeight: 700 }}>{h} hour{h > 1 ? 's' : ''}</span>
                  {price !== null && <span style={{ display: 'block', fontSize: '13px', color: active ? 'var(--ag-accent)' : 'var(--ag-primary)', fontWeight: 700 }}>{lkr(price)}</span>}
                </button>
              )
            })}
          </div>
        </fieldset>

        <h2 style={{ fontSize: '14px', fontWeight: 700, color: '#0F172A', margin: '0 0 8px' }}>
          Choose a start time{hours > 1 ? ` (you'll get ${hours} consecutive hours)` : ''}
        </h2>
        {hourly.length === 0 ? (
          <p style={{ fontSize: '14px', color: '#475569', margin: 0 }}>No {COURT_TYPE_LABEL[activeType].toLowerCase()} times left on this date.</p>
        ) : (
          <div role="radiogroup" aria-label="Start time" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: '8px' }}>
            {hourly.map((s, i) => {
              const run = runFrom(i)
              const st = status(s)
              const selected = selection?.some((x) => x.id === s.id) ?? false
              const isStart = s.id === selectedStart && !!selection
              // A later hour of the chosen run belongs to that ONE booking.
              const includedHour = selected && !isStart
              const reason = st !== 'available' ? getStatusLabel(st) : !run ? 'Next hour not free' : ''
              const endLabel = run ? time12(run[run.length - 1].end_time) : time12(s.end_time)
              return (
                <button key={s.id} role="radio" aria-checked={isStart} disabled={!run} className="ag-tap"
                  onClick={() => setSelectedStart(s.id)}
                  aria-label={includedHour ? `${time12(s.start_time)} to ${time12(s.end_time)}, included in your ${selection!.length}-hour booking`
                    : run ? `${time12(s.start_time)} to ${endLabel}, ${lkr(run.reduce((a, x) => a + Number(x.price_lkr), 0))}` : `${time12(s.start_time)}, not available: ${reason}`}
                  style={{
                    textAlign: 'left', borderRadius: '10px', padding: '10px 12px', cursor: run ? 'pointer' : 'not-allowed',
                    background: includedHour ? 'var(--ag-primary-hover)' : selected ? 'var(--ag-primary-deep)' : run ? '#ECFDF5' : '#F1F5F9',
                    color: selected ? '#fff' : run ? '#065F46' : '#64748B',
                    border: `2px solid ${selected ? 'var(--ag-primary-deep)' : run ? '#6EE7B7' : '#E2E8F0'}`,
                  }}>
                  <span style={{ display: 'block', fontSize: '14px', fontWeight: 700 }}>{time12(s.start_time)}</span>
                  <span style={{ display: 'block', fontSize: '12px' }}>
                    {includedHour ? `Included (${time12(s.start_time)}–${time12(s.end_time)})` : isStart && selection ? `Start · until ${endLabel}` : run ? `until ${endLabel}` : reason}
                  </span>
                </button>
              )
            })}
          </div>
        )}

        {/* Space so the fixed summary bar never covers the last start times. */}
        {selection && <div aria-hidden="true" style={{ height: '96px' }} />}
        <div aria-live="polite" style={{ position: 'fixed', left: 0, right: 0, bottom: 0, padding: '0 16px 16px', zIndex: 50, pointerEvents: 'none' }}>
          {selection && (
            <div style={{ maxWidth: '648px', margin: '0 auto', pointerEvents: 'auto', background: 'var(--ag-primary-deep)', color: '#fff', borderRadius: '14px', padding: '14px 16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap', boxShadow: '0 8px 24px rgba(18,38,61,0.25)' }}>
              <div>
                <p style={{ margin: 0, fontSize: '15px', fontWeight: 700 }}>
                  {COURT_TYPE_LABEL[activeType]} · {time12(selection[0].start_time)} – {time12(selection[selection.length - 1].end_time)}
                </p>
                <p style={{ margin: 0, fontSize: '13px', color: 'var(--ag-accent-soft)' }}>
                  {selection.length} hour{selection.length > 1 ? 's' : ''} · {lkr(total)}
                </p>
              </div>
              {booking.canBook ? (
                <button onClick={() => goToBooking(selection.map((x) => x.id))} className="ag-tap"
                  style={{ background: 'var(--ag-accent)', color: 'var(--ag-primary-deep)', border: 'none', borderRadius: '10px', padding: '10px 18px', fontSize: '15px', fontWeight: 800, cursor: 'pointer' }}>
                  Continue
                </button>
              ) : (
                <span style={{ fontSize: '14px', color: 'var(--ag-accent-soft)' }}>{booking.mode === 'closed' ? 'Booking paused' : 'Online booking opens soon'}</span>
              )}
            </div>
          )}
        </div>
      </div>
    )
  }

  if (loading) {
    return (
      <div style={{ minHeight: '100vh', background: '#F8FAFC', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'system-ui, sans-serif' }}>
        <p style={{ color: '#64748B', fontSize: '14px' }}>Loading...</p>
      </div>
    )
  }

  if (!court) {
    return (
      <div style={{ minHeight: '100vh', background: '#F8FAFC', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'system-ui, sans-serif' }}>
        {loadError ? (
          <div style={{ textAlign: 'center' }}>
            <p style={{ color: '#334155', fontSize: '14px', margin: '0 0 12px' }}>Could not load this court. Please check your connection.</p>
            <button onClick={() => window.location.reload()} className="ag-tap"
              style={{ background: 'var(--ag-primary)', color: '#fff', border: 'none', borderRadius: '8px', padding: '10px 18px', fontSize: '14px', fontWeight: 700, cursor: 'pointer' }}>
              Try again
            </button>
          </div>
        ) : (
          <p style={{ color: '#64748B', fontSize: '14px' }}>Court not found.</p>
        )}
      </div>
    )
  }

  const card: React.CSSProperties = { background: '#fff', borderRadius: '14px', border: '0.5px solid #E2E8F0', padding: '20px' }
  const chip: React.CSSProperties = { fontSize: '12px', background: '#F1F5F9', color: '#334155', padding: '4px 10px', borderRadius: '20px' }
  const dateLabel = new Date(`${selectedDate}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })

  return (
    <main style={{ minHeight: '100vh', background: '#F8FAFC', fontFamily: 'system-ui, sans-serif' }}>
      <Navbar />

      <div style={{ maxWidth: '1120px', margin: '0 auto', padding: '24px 16px 48px' }}>
        <a href="/" style={{ fontSize: '13px', color: 'var(--ag-primary)', textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: '4px', marginBottom: '20px' }}>
          ← Back to courts
        </a>

        <div className="ag-court-layout">
          {/* Court information */}
          <section className="ag-court-info" aria-label="Court details" style={card}>
            <CourtGallery name={court.name} images={court.images ?? []} />
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '8px', marginBottom: '16px' }}>
              <div>
                <h1 style={{ fontSize: '20px', fontWeight: '700', color: '#0F172A', margin: '0 0 4px' }}>{court.name}</h1>
                {court.locations && <p style={{ fontSize: '13px', color: '#64748B', margin: '0 0 1px' }}>{court.locations.name}</p>}
                {court.locations?.address && <p style={{ fontSize: '12px', color: '#475569', margin: 0 }}>{court.locations.address}</p>}
                {court.locations?.google_maps_url && isGoogleMapsUrl(court.locations.google_maps_url) && (
                  <a href={court.locations.google_maps_url} target="_blank" rel="noopener noreferrer"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', marginTop: '6px', fontSize: '13px', fontWeight: 600, color: 'var(--ag-primary)' }}>
                    Open in Google Maps<span className="ag-sr-only"> (opens in a new tab)</span>
                    <Icon name="external" size={14} />
                  </a>
                )}
              </div>
              <span style={{ fontSize: '11px', background: 'var(--ag-primary-soft)', color: 'var(--ag-primary)', padding: '4px 10px', borderRadius: '20px', fontWeight: 600, whiteSpace: 'nowrap', flexShrink: 0 }}>
                {court.sport_types.name}
              </span>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '16px' }}>
              <span style={chip}>Open {time12(court.operating_start)} – {time12(court.operating_end)}</span>
              <span style={chip}>{court.slot_duration_hrs}-hour slots</span>
              {allowsMultiHour(court) && <span style={chip}>Book up to {court.max_consecutive_slots} hours in a row</span>}
              {court.has_half_court && (
                <span style={{ ...chip, background: '#EFF6FF', color: '#1D4ED8' }}>
                  Half court: {court.weekend_full_court_only ? 'weekdays, ' : 'every day, '}before {time12(court.half_court_cutoff ?? '14:00:00')}
                </span>
              )}
            </div>

            {court.description?.trim() && (
              <p style={{ fontSize: '14px', lineHeight: 1.55, color: '#334155', margin: '0 0 16px', whiteSpace: 'pre-line' }}>{court.description.trim()}</p>
            )}

            <div style={{ borderTop: '1px solid #F1F5F9', paddingTop: '14px' }}>
              <h2 style={{ fontSize: '12px', color: '#64748B', fontWeight: '600', letterSpacing: '0.04em', margin: '0 0 8px' }}>PRICES</h2>
              <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: '4px' }}>
                {courtFacts(court).filter((l) => !l.startsWith('Open ')).map((line) => (
                  <li key={line} style={{ fontSize: '14px', color: '#0F172A' }}>{line}</li>
                ))}
              </ul>
              {court.has_half_court && (
                <p style={{ fontSize: '12px', color: '#64748B', margin: '8px 0 0' }}>
                  A full-court booking uses both halves. Half courts A and B can be booked by different groups at the same time.
                </p>
              )}
            </div>

            <div style={{ borderTop: '1px solid #F1F5F9', paddingTop: '14px', marginTop: '14px' }}>
              <h2 style={{ fontSize: '12px', color: '#64748B', fontWeight: '600', letterSpacing: '0.04em', margin: '0 0 8px' }}>ARENA RULES</h2>
              <p style={{ fontSize: '13px', color: '#334155', margin: '0 0 8px', lineHeight: 1.5 }}>
                Non-marking indoor shoes are mandatory. No food, gum or glass bottles on the court. You agree to the rules when you pay.
              </p>
              <ArenaRules compact />
              <a href="/rules" style={{ display: 'inline-block', marginTop: '8px', fontSize: '13px', color: 'var(--ag-primary)', fontWeight: 600 }}>Open the rules page</a>
            </div>
          </section>

          {/* Booking */}
          <section aria-label="Book a time" style={{ minWidth: 0 }}>
            <div style={{ ...card, padding: '16px 20px', marginBottom: '14px' }}>
              <h2 style={{ fontSize: '12px', color: '#64748B', fontWeight: '600', letterSpacing: '0.04em', margin: '0 0 10px' }}>SELECT DATE</h2>
              <AvailabilityCalendar courtId={courtId} value={selectedDate} today={today} onChange={setSelectedDate} />
            </div>

            <BookingModeBanner mode={booking.mode} isAdmin={booking.isAdmin} />

            {fullCourtOnlyDay && (
              <div role="status" style={{ background: '#F8FAFC', border: '1px solid #CBD5E1', color: '#334155', borderRadius: '10px', padding: '12px 16px', fontSize: '14px', lineHeight: 1.5, margin: '0 0 16px' }}>
                Full court only on this day{holiday?.reason ? ` (${holiday.reason})` : isWeekend(selectedDate) ? ' (weekend)' : ''}. Half courts are not offered on this date.
              </div>
            )}

            {!user && booking.mode === 'public' && (
              <div style={{ background: '#EFF6FF', border: '0.5px solid #BFDBFE', borderRadius: '10px', padding: '12px 16px', marginBottom: '14px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
                <p style={{ fontSize: '13px', color: '#1D4ED8', margin: 0 }}>Sign in to book a slot</p>
                <a href={`/auth?redirect=${encodeURIComponent(`/courts/${courtId}`)}`} style={{ background: '#1D4ED8', color: '#fff', padding: '6px 14px', borderRadius: '7px', fontSize: '12px', fontWeight: '600', textDecoration: 'none', whiteSpace: 'nowrap' }}>
                  Sign in
                </a>
              </div>
            )}

            <h2 style={{ fontSize: '16px', fontWeight: 700, color: '#0F172A', margin: '0 0 12px' }}>{dateLabel}</h2>

            {slotsLoading ? (
              <div style={{ ...card, padding: '48px', textAlign: 'center' }}>
                <p style={{ color: '#64748B', fontSize: '14px', margin: 0 }}>Loading slots...</p>
              </div>
            ) : visible.length === 0 ? (
              <div style={{ ...card, padding: '40px 24px', textAlign: 'center' }}>
                <p style={{ fontSize: '15px', fontWeight: '600', color: '#0F172A', margin: '0 0 4px' }}>
                  {slots.length ? 'All times on this date have passed' : 'No slots for this date'}
                </p>
                <p style={{ fontSize: '13px', color: '#64748B', margin: 0 }}>Pick a highlighted date in the calendar.</p>
              </div>
            ) : allowsMultiHour(court) ? (
              renderMultiHourSelector()
            ) : (
              <>
                <div style={{ display: 'flex', gap: '12px', marginBottom: '12px', flexWrap: 'wrap' }}>
                  {[
                    { color: '#ECFDF5', border: '#6EE7B7', label: 'Available' },
                    { color: '#FFFBEB', border: '#FCD34D', label: 'Reserved' },
                    { color: '#F8FAFC', border: '#E2E8F0', label: 'Booked' },
                    { color: '#F1F5F9', border: '#CBD5E1', label: 'Not available' },
                  ].map((item) => (
                    <div key={item.label} style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                      <div style={{ width: '10px', height: '10px', borderRadius: '3px', background: item.color, border: `1px solid ${item.border}` }} />
                      <span style={{ fontSize: '12px', color: '#475569' }}>{item.label}</span>
                    </div>
                  ))}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  {Object.entries(timeGroups).map(([timeKey, group]) => {
                    const [start, end] = timeKey.split('-')
                    return (
                      <div key={timeKey} style={{ ...card, padding: '16px' }}>
                        <h3 style={{ fontSize: '14px', fontWeight: '700', color: '#0F172A', margin: '0 0 12px' }}>{time12(start)} – {time12(end)}</h3>
                        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                          {group.full_court && renderSlotCard(group.full_court, 'Full court')}
                          {!fullCourtOnlyDay && group.half_a && renderSlotCard(group.half_a, 'Half court A')}
                          {!fullCourtOnlyDay && group.half_b && renderSlotCard(group.half_b, 'Half court B')}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </>
            )}
          </section>
        </div>
      </div>
    </main>
  )
}
