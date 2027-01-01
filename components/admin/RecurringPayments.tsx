'use client'

// Admin: mark each recurring session Paid or Unpaid, and see who changed it.
// Writes only through admin_set_recurring_payment (one row per session, so a
// session is never counted twice in revenue).
import { useCallback, useEffect, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { apiPost, rpcErrorCode } from '@/lib/apiClient'

interface Occurrence {
  recurring_id: string
  company_name: string
  court_name: string
  occurrence_date: string
  start_time: string
  end_time: string
  is_active: boolean
  scheduled: boolean
  needs_payment: boolean
  price_lkr: number
  status: 'paid' | 'unpaid'
  amount_lkr: number
  paid_at: string | null
  updated_at: string | null
  updated_by_name: string | null
  note: string | null
  contact_phone: string | null
  reminder_count: number
  last_reminded_at: string | null
}

interface HistoryEvent {
  id: number
  from_status: string | null
  to_status: string
  amount_lkr: number
  note: string | null
  created_at: string
  actor_name: string
}

const ERRORS: Record<string, string> = {
  not_an_occurrence: 'That date is not one of this booking\'s sessions.',
  invalid_amount: 'Enter an amount of 0 or more.',
  recurring_not_found: 'This recurring booking no longer exists.',
  forbidden: 'Only admins can change payments.',
  no_contact_phone: 'Add the client\'s phone first: Edit contact on the booking below.',
  invalid_contact_phone: 'The client\'s phone is not a valid Sri Lankan mobile number. Fix it with Edit contact.',
  already_paid: 'This session is already marked paid.',
  no_charge: 'This booking has no price, so there is nothing to collect.',
  bank_details_not_set: 'Bank details for reminders are not set yet (PAYMENT_BANK_DETAILS in Vercel).',
  sms_failed: 'The SMS could not be sent. Try WhatsApp or Copy.',
  sms_already_sent: 'An SMS was already sent for this session in the last 10 minutes.',
  sms_not_configured: 'SMS is not configured.',
}

function colomboToday(offsetDays = 0) {
  const d = new Date(Date.now() + 5.5 * 3600e3 + offsetDays * 86400e3)
  return d.toISOString().slice(0, 10)
}
const lkr = (n: number) => `LKR ${Number(n || 0).toLocaleString()}`
const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Colombo', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const dayLabel = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' })

export default function RecurringPayments({ reloadKey = 0 }: { reloadKey?: number }) {
  const [from, setFrom] = useState(colomboToday(-7))
  const [to, setTo] = useState(colomboToday(7))
  const [showFree, setShowFree] = useState(false)
  const [rows, setRows] = useState<Occurrence[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [openHistory, setOpenHistory] = useState<string | null>(null)
  const [history, setHistory] = useState<HistoryEvent[]>([])
  const [remindOpen, setRemindOpen] = useState<string | null>(null)
  const [draft, setDraft] = useState<{ key: string; text: string; note: string } | null>(null)

  const load = useCallback(async () => {
    const { data, error } = await supabase.rpc('admin_recurring_occurrences', { p_from: from, p_to: to })
    setError('')
    if (error) setError(error.message.includes('admin_recurring_occurrences') ? 'Payments are not set up yet (database update pending).' : 'Could not load sessions. ' + error.message)
    setRows((data as Occurrence[]) ?? [])
    setLoading(false)
  }, [from, to])

  useEffect(() => {
    let cancelled = false
    supabase.rpc('admin_recurring_occurrences', { p_from: from, p_to: to }).then(({ data, error }) => {
      if (cancelled) return
      setError(error ? (error.message.includes('admin_recurring_occurrences') ? 'Payments are not set up yet (database update pending).' : 'Could not load sessions. ' + error.message) : '')
      setRows((data as Occurrence[]) ?? [])
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [from, to, reloadKey])

  const key = (o: Occurrence) => `${o.recurring_id}:${o.occurrence_date}`

  const setStatus = async (o: Occurrence, status: 'paid' | 'unpaid') => {
    let amount: number | null = null
    let note: string | null = null
    if (status === 'paid') {
      const input = prompt(`Amount received for ${o.company_name} on ${dayLabel(o.occurrence_date)} (LKR)`, String(o.amount_lkr || o.price_lkr))
      if (input === null) return
      amount = Number(input.replace(/,/g, ''))
      if (!Number.isFinite(amount) || amount < 0) { setError(ERRORS.invalid_amount); return }
    } else {
      if (!confirm(`Mark ${o.company_name} on ${dayLabel(o.occurrence_date)} as UNPAID? This removes ${lkr(o.amount_lkr)} from revenue.`)) return
      note = prompt('Reason (optional)') || null
    }
    setBusy(key(o)); setError('')
    const { error } = await supabase.rpc('admin_set_recurring_payment', {
      p_recurring_id: o.recurring_id, p_date: o.occurrence_date, p_status: status, p_amount: amount, p_note: note,
    })
    setBusy(null)
    if (error) { setError(ERRORS[rpcErrorCode(error) ?? ''] ?? 'Could not update. ' + error.message); return }
    await load()
    if (openHistory === key(o)) await showHistory(o, true)
  }

  const showHistory = async (o: Occurrence, keepOpen = false) => {
    const k = key(o)
    if (openHistory === k && !keepOpen) { setOpenHistory(null); return }
    setOpenHistory(k); setHistory([])
    const { data } = await supabase.rpc('admin_recurring_payment_history', { p_recurring_id: o.recurring_id, p_date: o.occurrence_date })
    setHistory((data as HistoryEvent[]) ?? [])
  }

  const remind = async (o: Occurrence, channel: 'whatsapp' | 'sms' | 'copy') => {
    const k = key(o)
    if (channel === 'sms' && !confirm(`Send an SMS payment reminder to ${o.contact_phone}?`)) return
    // Open the WhatsApp tab now (inside the click) so the browser doesn't block it.
    const wa = channel === 'whatsapp' ? window.open('about:blank', '_blank') : null
    setBusy(k); setError('')
    const r = await apiPost<{ ok?: boolean; error?: string; message?: string; whatsapp_url?: string | null }>('/api/admin/recurring-reminder',
      { recurring_id: o.recurring_id, date: o.occurrence_date, channel })
    setBusy(null)
    if (!r.ok || !r.data.message) {
      wa?.close()
      setError(ERRORS[r.data.error ?? ''] ?? 'Could not prepare the reminder.')
      return
    }
    if (wa && r.data.whatsapp_url) wa.location.href = r.data.whatsapp_url
    let note = channel === 'sms' ? 'SMS sent.' : channel === 'whatsapp' ? 'WhatsApp opened — press send there.' : ''
    if (channel === 'copy') {
      try { await navigator.clipboard.writeText(r.data.message); note = 'Copied.' } catch { note = 'Select the text and copy it.' }
    }
    setDraft({ key: k, text: r.data.message, note })
    setRemindOpen(null)
    await load()
  }

  const visible = rows.filter((o) => showFree || o.needs_payment)
  const paid = visible.filter((o) => o.needs_payment && o.status === 'paid')
  const unpaid = visible.filter((o) => o.needs_payment && o.status === 'unpaid')
  const hiddenFree = rows.filter((o) => !o.needs_payment).length

  const input = { border: '0.5px solid #CBD5E1', borderRadius: '8px', padding: '6px 8px', fontSize: '13px' }
  const btn = (bg: string, fg: string) => ({ background: bg, color: fg, border: 'none', borderRadius: '7px', padding: '6px 12px', fontSize: '12px', fontWeight: 600, cursor: 'pointer' })

  return (
    <div style={{ background: '#fff', borderRadius: '12px', border: '0.5px solid #E2E8F0', padding: '18px', marginBottom: '20px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px', marginBottom: '12px' }}>
        <div>
          <p style={{ fontSize: '15px', fontWeight: 700, color: '#0F172A', margin: '0 0 2px' }}>Session payments</p>
          <p style={{ fontSize: '12px', color: '#64748B', margin: 0 }}>Mark each session Paid when the money is received. Paid sessions are added to total revenue once.</p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <input type="date" aria-label="From" value={from} onChange={(e) => setFrom(e.target.value)} style={input} />
          <span style={{ fontSize: '12px', color: '#64748B' }}>to</span>
          <input type="date" aria-label="To" value={to} onChange={(e) => setTo(e.target.value)} style={input} />
        </div>
      </div>

      <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', fontSize: '12px', color: '#334155', marginBottom: '12px' }}>
        <span>Paid: <b>{paid.length}</b> ({lkr(paid.reduce((s, o) => s + Number(o.amount_lkr), 0))})</span>
        <span style={{ color: unpaid.length ? '#B91C1C' : '#334155' }}>Unpaid: <b>{unpaid.length}</b> ({lkr(unpaid.reduce((s, o) => s + Number(o.amount_lkr), 0))})</span>
        {hiddenFree > 0 && (
          <label style={{ display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}>
            <input type="checkbox" checked={showFree} onChange={(e) => setShowFree(e.target.checked)} />
            Show {hiddenFree} no-charge session{hiddenFree === 1 ? '' : 's'}
          </label>
        )}
      </div>

      {error && <p role="alert" style={{ fontSize: '13px', color: '#B91C1C', background: '#FEF2F2', borderRadius: '8px', padding: '8px 12px', margin: '0 0 12px' }}>{error}</p>}

      {loading ? <p style={{ fontSize: '13px', color: '#64748B' }}>Loading sessions…</p>
        : visible.length === 0 ? (
          <p style={{ fontSize: '13px', color: '#64748B', margin: 0 }}>
            {rows.length ? 'No sessions with a price in this range. Set a price on a recurring booking below to track its payments.' : 'No recurring sessions in this range.'}
          </p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {visible.map((o) => {
              const k = key(o)
              const isPaid = o.status === 'paid'
              return (
                <div key={k} style={{ border: '0.5px solid #E2E8F0', borderRadius: '10px', padding: '10px 12px', background: !o.needs_payment ? '#F8FAFC' : isPaid ? '#F0FDF4' : '#FFFFFF' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
                    <div style={{ minWidth: 0 }}>
                      <p style={{ fontSize: '13px', fontWeight: 600, color: '#0F172A', margin: 0 }}>
                        {dayLabel(o.occurrence_date)} · {o.start_time.slice(0, 5)}–{o.end_time.slice(0, 5)} · {o.company_name}
                      </p>
                      <p style={{ fontSize: '12px', color: '#64748B', margin: '2px 0 0' }}>
                        {o.court_name} · {o.needs_payment ? lkr(o.amount_lkr) : 'No charge'}
                        {!o.is_active && ' · booking inactive'}
                        {!o.scheduled && ' · not on the calendar'}
                        {o.updated_at && o.updated_by_name && ` · updated by ${o.updated_by_name}, ${when(o.updated_at)}`}
                        {o.reminder_count > 0 && o.last_reminded_at && ` · reminded ${o.reminder_count}×, last ${when(o.last_reminded_at)}`}
                      </p>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      {o.needs_payment && (
                        <span style={{ fontSize: '11px', fontWeight: 700, padding: '2px 8px', borderRadius: '20px', background: isPaid ? '#DCFCE7' : '#FEE2E2', color: isPaid ? '#166534' : '#B91C1C' }}>
                          {isPaid ? 'PAID' : 'UNPAID'}
                        </span>
                      )}
                      {isPaid
                        ? <button disabled={busy === k} onClick={() => setStatus(o, 'unpaid')} style={btn('#F1F5F9', '#334155')}>Mark unpaid</button>
                        : <button disabled={busy === k} onClick={() => setStatus(o, 'paid')} style={btn('#16A34A', '#fff')}>Mark paid</button>}
                      {o.needs_payment && !isPaid && (
                        <button disabled={busy === k} onClick={() => setRemindOpen(remindOpen === k ? null : k)} style={btn('#FEF3C7', '#92400E')}>Remind</button>
                      )}
                      {o.updated_at && <button onClick={() => showHistory(o)} style={btn('#EFF6FF', '#1D4ED8')}>{openHistory === k ? 'Hide' : 'History'}</button>}
                    </div>
                  </div>
                  {remindOpen === k && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '8px', paddingTop: '8px', borderTop: '0.5px solid #E2E8F0' }}>
                      <span style={{ fontSize: '12px', color: '#64748B' }}>
                        Send payment reminder{o.contact_phone ? ` to ${o.contact_phone}` : ' (no phone saved — Copy only)'}:
                      </span>
                      <button disabled={busy === k || !o.contact_phone} onClick={() => remind(o, 'whatsapp')} style={btn('#DCFCE7', '#166534')}>WhatsApp</button>
                      <button disabled={busy === k || !o.contact_phone} onClick={() => remind(o, 'sms')} style={btn('#EFF6FF', '#1D4ED8')}>SMS</button>
                      <button disabled={busy === k} onClick={() => remind(o, 'copy')} style={btn('#F1F5F9', '#334155')}>Copy message</button>
                    </div>
                  )}
                  {draft?.key === k && (
                    <div style={{ marginTop: '8px' }}>
                      <textarea readOnly value={draft.text} rows={3} onFocus={(e) => e.currentTarget.select()}
                        style={{ width: '100%', boxSizing: 'border-box', fontSize: '12px', border: '0.5px solid #CBD5E1', borderRadius: '8px', padding: '6px 8px' }} />
                      <p style={{ fontSize: '11px', color: '#166534', margin: '2px 0 0' }}>{draft.note}</p>
                    </div>
                  )}
                  {openHistory === k && (
                    <ul style={{ margin: '8px 0 0', padding: '8px 0 0 18px', borderTop: '0.5px solid #E2E8F0', fontSize: '12px', color: '#334155' }}>
                      {history.length === 0 ? <li>Loading…</li> : history.map((e) => (
                        <li key={e.id}>
                          {when(e.created_at)} — {e.actor_name}: {e.from_status ? `${e.from_status} → ` : ''}{e.to_status} ({lkr(e.amount_lkr)}){e.note ? ` — ${e.note}` : ''}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )
            })}
          </div>
        )}
    </div>
  )
}
