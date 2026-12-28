'use client'

import { useEffect, useState } from 'react'
import { useParams, useRouter, useSearchParams } from 'next/navigation'
import { supabase, getCurrentUser } from '@/lib/supabase'
import Navbar from '@/components/Navbar'
import { apiPost } from '@/lib/apiClient'
import { userMessage } from '@/lib/userMessages'
import { rpcErrorCode } from '@/lib/apiClient'
import { useBookingMode } from '@/lib/useBookingMode'
import BookingModeBanner from '@/components/BookingModeBanner'
import { time12 } from '@/lib/courtInfo'

type InitResponse =
  | { mode: 'payhere'; action: string; fields: Record<string, string>; hold_expires_at: string }
  | { mode: 'simulation'; order_id: string; amount: string; hold_expires_at: string }

interface Slot {
  id: string
  slot_date: string
  start_time: string
  end_time: string
  court_type: string
  status: string
  price_lkr: number
  court_id: string
  locked_by: string
  lock_expires_at: string
}

interface Court {
  id: string
  name: string
  locations: { name: string; address: string }
  sport_types: { name: string }
}

interface Profile {
  full_name: string
  phone: string
}

const COURT_TYPE_LABELS: Record<string, string> = {
  full_court: 'Full Court',
  half_a: 'Half Court A',
  half_b: 'Half Court B',
}

export default function PaymentPage() {
  const params = useParams()
  const router = useRouter()
  const slotId = params.slotId as string

  const [slot, setSlot] = useState<Slot | null>(null)
  // All hours of the hold (2 for a two-hour Solo Court reservation). Display
  // only — the server charges exactly the sum of these slots' prices.
  const [group, setGroup] = useState<Slot[]>([])
  const [court, setCourt] = useState<Court | null>(null)
  const [profile, setProfile] = useState<Profile | null>(null)
  const [user, setUser] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [timeLeft, setTimeLeft] = useState(0)
  const [processing, setProcessing] = useState(false)
  const [rulesAccepted, setRulesAccepted] = useState(false)
  const [simOrder, setSimOrder] = useState<string | null>(null)
  const [payError, setPayError] = useState('')
  // Known even when the reservation is gone, so "Back to court" always works.
  const [courtId, setCourtId] = useState<string | null>(null)
  // Set when the customer comes back (e.g. browser Back) to a slot they already booked.
  const [myBooking, setMyBooking] = useState<{ order: string | null } | null>(null)
  const [nameInput, setNameInput] = useState('')
  const [nameSaving, setNameSaving] = useState(false)
  const [nameError, setNameError] = useState('')
  const searchParams = useSearchParams()
  const cancelledAtGateway = searchParams.get('cancelled') === '1'
  const booking = useBookingMode()

  useEffect(() => {
    const init = async () => {
      const currentUser = await getCurrentUser()
      if (!currentUser) { router.push('/auth'); return }
      setUser(currentUser)

      const { data: profileData } = await supabase
        .from('profiles').select('full_name, phone').eq('id', currentUser.id).single()
      if (profileData) setProfile(profileData)

      const { data: slotData } = await supabase
        .from('slots').select('*').eq('id', slotId).single()

      if (!slotData) { setError('Slot not found.'); setLoading(false); return }
      setCourtId(slotData.court_id)

      if (slotData.status !== 'locked' || slotData.locked_by !== currentUser.id) {
        // Already booked by this customer (e.g. Back after paying)? Say so instead of "expired".
        const { data: own } = await supabase.from('bookings').select('idempotency_key')
          .eq('slot_id', slotId).eq('user_id', currentUser.id).in('status', ['confirmed', 'cancellation_requested'])
          .order('created_at', { ascending: false }).limit(1).maybeSingle()
        if (own) { setMyBooking({ order: own.idempotency_key ?? null }); setLoading(false); return }
        setError('Your reservation has expired or is invalid. Please go back and book again.')
        setLoading(false)
        return
      }

      const expiresAt = new Date(slotData.lock_expires_at).getTime()
      const remaining = Math.floor((expiresAt - Date.now()) / 1000)
      if (remaining <= 0) {
        setError('Your reservation has expired. Please go back and book again.')
        setLoading(false)
        return
      }

      setSlot(slotData)
      const { data: held } = await supabase.from('slots').select('*')
        .eq('court_id', slotData.court_id).eq('locked_by', currentUser.id)
        .eq('status', 'locked').eq('lock_expires_at', slotData.lock_expires_at)
        .order('slot_date').order('start_time')
      setGroup((held && held.length ? held : [slotData]) as Slot[])
      setTimeLeft(remaining)

      const { data: courtData } = await supabase
        .from('courts').select('*, locations(name, address), sport_types(name)').eq('id', slotData.court_id).single()
      if (courtData) setCourt(courtData)
      setLoading(false)
    }
    init()
  }, [slotId, router])

  useEffect(() => {
    if (timeLeft <= 0) return
    const timer = setInterval(() => {
      setTimeLeft(prev => {
        if (prev <= 1) {
          clearInterval(timer)
          setError('Your reservation has expired. Please go back and book again.')
          return 0
        }
        return prev - 1
      })
    }, 1000)
    return () => clearInterval(timer)
  }, [timeLeft > 0])

  const formatTime = (seconds: number) => {
    const m = Math.floor(seconds / 60).toString().padStart(2, '0')
    const s = (seconds % 60).toString().padStart(2, '0')
    return `${m}:${s}`
  }

  const formatDate = (dateStr: string) => {
    const date = new Date(dateStr + 'T00:00:00')
    return date.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
  }

  const timerColor = timeLeft < 120 ? '#DC2626' : timeLeft < 300 ? '#D97706' : 'var(--ag-primary)'
  const timerBg = timeLeft < 120 ? '#FEE2E2' : timeLeft < 300 ? '#FFFBEB' : '#ECFDF5'
  const timerBorder = timeLeft < 120 ? '#FECACA' : timeLeft < 300 ? '#FDE68A' : '#6EE7B7'

  // Payment is started on the server (amount from the slot, signed request).
  // The booking is confirmed only by PayHere's verified server notification —
  // never by this page.
  const total = group.length ? group.reduce((sum, g) => sum + Number(g.price_lkr), 0) : Number(slot?.price_lkr ?? 0)

  const startPayment = async () => {
    if (!slot) return
    setProcessing(true)
    setPayError('')
    const res = await apiPost<InitResponse & { error?: string }>('/api/payments/initiate', { slotId, rulesAccepted })
    if (!res.ok) {
      if (res.data.error === 'phone_not_verified') { router.push(`/booking/${slotId}/verify`); return }
      setPayError(userMessage(res.data.error))
      setProcessing(false)
      return
    }
    if (res.data.mode === 'payhere') {
      const form = document.createElement('form')
      form.method = 'POST'
      form.action = res.data.action
      for (const [k, v] of Object.entries(res.data.fields)) {
        const input = document.createElement('input')
        input.type = 'hidden'; input.name = k; input.value = v
        form.appendChild(input)
      }
      document.body.appendChild(form)
      form.submit()
      return
    }
    // Non-production test mode only (the server refuses it in production).
    setSimOrder(res.data.order_id)
    setProcessing(false)
  }

  // Pre-launch admin test booking: confirms the admin's own hold without any
  // payment. The database records it as a test booking (never revenue) and
  // refuses it for anyone who is not an admin.
  const confirmTestBooking = async () => {
    if (!slot) return
    if (!window.confirm('Confirm this as a TEST booking with no payment? It will be deleted before launch.')) return
    setProcessing(true)
    setPayError('')
    const { data, error: rpcError } = await supabase.rpc('admin_confirm_test_booking', { p_slot_id: slotId })
    if (rpcError || !data) {
      setPayError(userMessage(rpcErrorCode(rpcError), 'Could not confirm the test booking.'))
      setProcessing(false)
      return
    }
    router.push(`/booking/${slotId}/payment/success?order=${encodeURIComponent(data.order_id as string)}`)
  }

  const simulate = async (outcome: 'success' | 'failed') => {
    if (!simOrder) return
    setProcessing(true)
    const res = await apiPost<{ result?: string; error?: string }>('/api/payments/simulate', { orderId: simOrder, outcome })
    if (!res.ok) { setPayError(userMessage(res.data.error)); setProcessing(false); return }
    router.push(`/booking/${slotId}/payment/success?order=${encodeURIComponent(simOrder)}`)
  }

  if (loading) {
    return (
      <div style={{ minHeight: '100vh', background: '#F8FAFC', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'system-ui, sans-serif' }}>
        <p style={{ color: '#64748B', fontSize: '14px' }}>Loading payment details...</p>
      </div>
    )
  }

  if (myBooking) {
    return (
      <div style={{ minHeight: '100vh', background: '#F8FAFC', fontFamily: 'system-ui, sans-serif' }}>
        <Navbar />
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '80px 16px' }}>
          <div role="status" style={{ background: '#fff', borderRadius: '14px', border: '0.5px solid #E2E8F0', padding: '40px', maxWidth: '400px', textAlign: 'center' }}>
            <div style={{ fontSize: '40px', marginBottom: '12px' }}>✅</div>
            <p style={{ fontSize: '16px', fontWeight: '700', color: '#0F172A', margin: '0 0 6px' }}>This slot is booked by you</p>
            <p style={{ fontSize: '14px', color: '#475569', margin: '0 0 18px' }}>Your booking is confirmed. There is nothing more to pay.</p>
            <div style={{ display: 'flex', gap: '8px', justifyContent: 'center', flexWrap: 'wrap' }}>
              <a href="/my-bookings" className="ag-tap"
                style={{ display: 'inline-flex', alignItems: 'center', background: 'var(--ag-primary)', color: '#fff', borderRadius: '8px', padding: '10px 20px', fontSize: '14px', fontWeight: '600', textDecoration: 'none' }}>
                My Bookings
              </a>
              {courtId && (
                <a href={`/courts/${courtId}`} className="ag-tap"
                  style={{ display: 'inline-flex', alignItems: 'center', background: '#F1F5F9', color: '#334155', borderRadius: '8px', padding: '10px 20px', fontSize: '14px', fontWeight: '600', textDecoration: 'none' }}>
                  Back to court
                </a>
              )}
            </div>
          </div>
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div style={{ minHeight: '100vh', background: '#F8FAFC', fontFamily: 'system-ui, sans-serif' }}>
        <Navbar />
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '80px 16px' }}>
          <div style={{ background: '#fff', borderRadius: '14px', border: '0.5px solid #E2E8F0', padding: '40px', maxWidth: '400px', textAlign: 'center' }}>
            <div style={{ fontSize: '40px', marginBottom: '12px' }}>⏱</div>
            <p style={{ fontSize: '15px', fontWeight: '600', color: '#0F172A', marginBottom: '8px' }}>{error}</p>
            <a href={courtId ? `/courts/${courtId}` : '/'}
              style={{ display: 'inline-block', background: 'var(--ag-primary)', color: '#fff', borderRadius: '8px', padding: '10px 24px', fontSize: '14px', fontWeight: '600', textDecoration: 'none', marginTop: '8px' }}>
              {courtId ? 'Back to court' : 'Find a court'}
            </a>
          </div>
        </div>
      </div>
    )
  }

  // Bookings need a customer name (shown to admins, sent to PayHere). Older
  // email accounts have none, so it is asked for here, once.
  const needsName = !!profile && !profile.full_name?.trim()
  const saveName = async () => {
    const name = nameInput.trim()
    if (name.length < 2 || name.length > 80) { setNameError('Enter your full name (2–80 characters).'); return }
    if (!user) return
    setNameSaving(true)
    setNameError('')
    const { error: saveError } = await supabase.from('profiles').update({ full_name: name }).eq('id', user.id)
    setNameSaving(false)
    if (saveError) { setNameError('Could not save your name. Please try again.'); return }
    setProfile((p) => (p ? { ...p, full_name: name } : p))
  }
  const blocked = processing || timeLeft <= 0 || needsName || !rulesAccepted

  return (
    <main style={{ minHeight: '100vh', background: '#F8FAFC', fontFamily: 'system-ui, sans-serif' }}>
      <Navbar />

      {/* Floating timer */}
      {timeLeft > 0 && (
        <div style={{ position: 'fixed', bottom: '24px', left: '50%', transform: 'translateX(-50%)', zIndex: 100, background: timerBg, border: `1px solid ${timerBorder}`, borderRadius: '40px', padding: '10px 24px', display: 'flex', alignItems: 'center', gap: '10px', boxShadow: '0 4px 24px rgba(0,0,0,0.12)' }}>
          <span style={{ fontSize: '18px' }}>⏱</span>
          <div>
            <p style={{ fontSize: '11px', color: timerColor, margin: '0 0 1px', fontWeight: '500', opacity: 0.8 }}>Time remaining to complete payment</p>
            <p style={{ fontSize: '22px', fontWeight: '800', color: timerColor, margin: 0, letterSpacing: '0.04em' }}>{formatTime(timeLeft)}</p>
          </div>
          {timeLeft < 120 && (
            <span style={{ fontSize: '12px', color: '#B91C1C', fontWeight: '600', background: '#FEE2E2', padding: '3px 8px', borderRadius: '20px' }}>Hurry!</span>
          )}
        </div>
      )}

      <div style={{ maxWidth: '520px', margin: '32px auto', padding: '0 16px 120px' }}>
        <BookingModeBanner mode={booking.mode} isAdmin={booking.isAdmin} />

        {/* Steps */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '24px' }}>
          {['Reserve slot', 'Verify phone', 'Payment'].map((step, i) => (
            <div key={step} style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <div style={{
                  width: '22px', height: '22px', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '11px', fontWeight: '700',
                  background: i < 2 ? '#ECFDF5' : 'var(--ag-primary)',
                  color: i < 2 ? 'var(--ag-primary)' : '#fff',
                }}>
                  {i < 2 ? '✓' : '3'}
                </div>
                <span style={{ fontSize: '12px', color: i === 2 ? '#0F172A' : '#94A3B8', fontWeight: i === 2 ? '600' : '400' }}>{step}</span>
              </div>
              {i < 2 && <div style={{ width: '24px', height: '0.5px', background: '#E2E8F0' }} />}
            </div>
          ))}
        </div>

        {/* Booking Summary */}
        {slot && court && (
          <div style={{ background: '#fff', borderRadius: '14px', border: '0.5px solid #E2E8F0', padding: '20px', marginBottom: '14px' }}>
            <p style={{ fontSize: '11px', color: '#64748B', fontWeight: '500', letterSpacing: '0.04em', margin: '0 0 14px' }}>BOOKING SUMMARY</p>
            <div style={{ display: 'flex', gap: '12px', marginBottom: '16px' }}>
              <div style={{ width: '48px', height: '48px', background: '#ECFDF5', borderRadius: '10px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '22px', flexShrink: 0 }}>🏀</div>
              <div>
                <p style={{ fontSize: '15px', fontWeight: '700', color: '#0F172A', margin: '0 0 2px' }}>{court.name}</p>
                <p style={{ fontSize: '12px', color: '#64748B', margin: 0 }}>📍 {court.locations.name}</p>
              </div>
            </div>
            <div style={{ background: '#F8FAFC', borderRadius: '10px', padding: '14px', marginBottom: '16px' }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <div>
                  <p style={{ fontSize: '11px', color: '#64748B', margin: '0 0 3px' }}>Date</p>
                  <p style={{ fontSize: '13px', fontWeight: '600', color: '#0F172A', margin: 0 }}>{formatDate(slot.slot_date)}</p>
                </div>
                <div>
                  <p style={{ fontSize: '11px', color: '#64748B', margin: '0 0 3px' }}>Time</p>
                  <p style={{ fontSize: '13px', fontWeight: '600', color: '#0F172A', margin: 0 }}>{time12((group[0] ?? slot).start_time)} – {time12((group[group.length - 1] ?? slot).end_time)}{group.length > 1 ? ` (${group.length} hours)` : ''}</p>
                </div>
                <div>
                  <p style={{ fontSize: '11px', color: '#64748B', margin: '0 0 3px' }}>Court type</p>
                  <p style={{ fontSize: '13px', fontWeight: '600', color: '#0F172A', margin: 0 }}>{COURT_TYPE_LABELS[slot.court_type]}</p>
                </div>
                <div>
                  <p style={{ fontSize: '11px', color: '#64748B', margin: '0 0 3px' }}>Sport</p>
                  <p style={{ fontSize: '13px', fontWeight: '600', color: '#0F172A', margin: 0 }}>{court.sport_types.name}</p>
                </div>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: '14px', borderTop: '0.5px solid #F1F5F9' }}>
              <div>
                <p style={{ fontSize: '12px', color: '#64748B', margin: '0 0 2px' }}>Total amount</p>
                <p style={{ fontSize: '28px', fontWeight: '800', color: 'var(--ag-primary)', margin: 0 }}>LKR {total.toLocaleString()}</p>
              </div>
              <div style={{ textAlign: 'right' }}>
                <p style={{ fontSize: '11px', color: '#64748B', margin: '0 0 2px' }}>Payment via</p>
                <p style={{ fontSize: '13px', fontWeight: '600', color: '#0F172A', margin: 0 }}>PayHere</p>
              </div>
            </div>
          </div>
        )}

        {/* Customer Details */}
        {profile && (
          <div style={{ background: '#fff', borderRadius: '14px', border: '0.5px solid #E2E8F0', padding: '20px', marginBottom: '14px' }}>
            <p style={{ fontSize: '11px', color: '#64748B', fontWeight: '500', letterSpacing: '0.04em', margin: '0 0 14px' }}>YOUR DETAILS</p>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
              <div>
                {needsName ? (
                  <div>
                    <label htmlFor="pay-name" style={{ display: 'block', fontSize: '12px', color: '#334155', fontWeight: 600, margin: '0 0 4px' }}>Your full name (needed for the booking)</label>
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <input id="pay-name" type="text" autoComplete="name" maxLength={80} value={nameInput}
                        onChange={(e) => { setNameInput(e.target.value); setNameError('') }}
                        style={{ flex: 1, minWidth: 0, border: '1px solid #94A3B8', borderRadius: '8px', padding: '8px 10px', fontSize: '15px' }} />
                      <button onClick={saveName} disabled={nameSaving} className="ag-tap"
                        style={{ background: 'var(--ag-primary)', color: '#fff', border: 'none', borderRadius: '8px', padding: '0 14px', fontSize: '14px', fontWeight: 600, cursor: nameSaving ? 'wait' : 'pointer' }}>
                        {nameSaving ? 'Saving…' : 'Save'}
                      </button>
                    </div>
                    {nameError && <p role="alert" style={{ fontSize: '12px', color: '#B91C1C', margin: '4px 0 0' }}>{nameError}</p>}
                  </div>
                ) : (
                  <>
                    <p style={{ fontSize: '11px', color: '#64748B', margin: '0 0 3px' }}>Name</p>
                    <p style={{ fontSize: '13px', fontWeight: '600', color: '#0F172A', margin: 0 }}>{profile.full_name}</p>
                  </>
                )}
              </div>
              <div>
                <p style={{ fontSize: '11px', color: '#64748B', margin: '0 0 3px' }}>Phone</p>
                <p style={{ fontSize: '13px', fontWeight: '600', color: '#0F172A', margin: 0 }}>{profile.phone}</p>
              </div>
              <div style={{ gridColumn: 'span 2' }}>
                <p style={{ fontSize: '11px', color: '#64748B', margin: '0 0 3px' }}>Email</p>
                <p style={{ fontSize: '13px', fontWeight: '600', color: '#0F172A', margin: 0 }}>{user?.email}</p>
              </div>
            </div>
          </div>
        )}

        {/* Payment Methods */}
        <div style={{ background: '#fff', borderRadius: '14px', border: '0.5px solid #E2E8F0', padding: '20px', marginBottom: '14px' }}>
          <p style={{ fontSize: '11px', color: '#64748B', fontWeight: '500', letterSpacing: '0.04em', margin: '0 0 14px' }}>ACCEPTED PAYMENT METHODS</p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
            {['💳 Visa / Mastercard', '📱 eZ Cash', '📱 FriMi', '📱 mCash', '🏦 Internet Banking'].map(method => (
              <span key={method} style={{ fontSize: '12px', background: '#F8FAFC', border: '0.5px solid #E2E8F0', color: '#475569', padding: '6px 12px', borderRadius: '8px' }}>{method}</span>
            ))}
          </div>
        </div>

        {cancelledAtGateway && (
          <div style={{ background: '#FFFBEB', border: '0.5px solid #FDE68A', borderRadius: '10px', padding: '12px 16px', marginBottom: '14px' }}>
            <p style={{ fontSize: '12px', color: '#92400E', margin: 0 }}>Payment was cancelled at PayHere. Your slot is still reserved until the timer ends — you can try again.</p>
          </div>
        )}
        {payError && (
          <div style={{ background: '#FEF2F2', border: '0.5px solid #FECACA', borderRadius: '10px', padding: '12px 16px', marginBottom: '14px' }}>
            <p style={{ fontSize: '12px', color: '#991B1B', margin: 0 }}>{payError}</p>
          </div>
        )}

        {/* Customers agree to the arena rules before paying; the server records the version. */}
        <label style={{ display: 'flex', gap: '10px', alignItems: 'flex-start', background: '#fff', border: `1px solid ${rulesAccepted ? '#6EE7B7' : '#CBD5E1'}`, borderRadius: '10px', padding: '12px 14px', marginBottom: '14px', cursor: 'pointer' }}>
          <input type="checkbox" checked={rulesAccepted} onChange={(e) => setRulesAccepted(e.target.checked)}
            style={{ width: '20px', height: '20px', marginTop: '1px', flexShrink: 0, accentColor: 'var(--ag-primary)' }} />
          <span style={{ fontSize: '14px', color: '#0F172A', lineHeight: 1.5 }}>
            I have read and agree to the{' '}
            <a href="/rules" target="_blank" rel="noopener noreferrer" style={{ color: 'var(--ag-primary)', fontWeight: 600 }}>arena rules<span className="ag-sr-only"> (opens in a new tab)</span></a>,
            including non-marking indoor shoes and using the court only during my booked time.
          </span>
        </label>

        {!simOrder ? (
          <button
            onClick={startPayment}
            disabled={blocked}
            style={{
              width: '100%', background: blocked ? '#94A3B8' : 'var(--ag-primary)',
              color: '#fff', border: 'none', borderRadius: '12px', padding: '16px',
              fontSize: '16px', fontWeight: '700', cursor: blocked ? 'not-allowed' : 'pointer',
              marginBottom: '12px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px',
            }}
          >
            {processing ? 'Redirecting to PayHere...' : `Pay LKR ${total.toLocaleString()} with PayHere`}
          </button>
        ) : (
          <div style={{ background: '#FFFBEB', border: '0.5px dashed #F59E0B', borderRadius: '12px', padding: '14px', marginBottom: '12px' }}>
            <p style={{ fontSize: '12px', color: '#92400E', margin: '0 0 10px', fontWeight: '600' }}>TEST ENVIRONMENT — simulated payment (not available on the live site)</p>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button onClick={() => simulate('success')} disabled={processing}
                style={{ flex: 1, background: 'var(--ag-primary)', color: '#fff', border: 'none', borderRadius: '8px', padding: '10px', fontWeight: 600, cursor: 'pointer' }}>
                Simulate success
              </button>
              <button onClick={() => simulate('failed')} disabled={processing}
                style={{ flex: 1, background: '#fff', color: '#991B1B', border: '0.5px solid #FECACA', borderRadius: '8px', padding: '10px', fontWeight: 600, cursor: 'pointer' }}>
                Simulate failure
              </button>
            </div>
          </div>
        )}

        {booking.testMode && (
          <button onClick={confirmTestBooking} disabled={blocked} className="ag-tap"
            style={{ width: '100%', background: '#fff', color: '#92400E', border: '2px dashed #D97706', borderRadius: '12px', padding: '14px', fontSize: '15px', fontWeight: 700, cursor: blocked ? 'not-allowed' : 'pointer', marginBottom: '12px' }}>
            Admin: confirm as test booking (no payment)
          </button>
        )}

        <p style={{ textAlign: 'center', fontSize: '12px', color: '#64748B', margin: '0 0 20px' }}>
          Your booking is confirmed only after PayHere confirms the payment, within your 10-minute reservation.
        </p>

        <div style={{ display: 'flex', justifyContent: 'center', gap: '20px', flexWrap: 'wrap' }}>
          {['🔒 SSL Secured', '✅ CBSL Approved', '📱 Instant SMS'].map(item => (
            <span key={item} style={{ fontSize: '11px', color: '#64748B' }}>{item}</span>
          ))}
        </div>
      </div>
    </main>
  )
}
