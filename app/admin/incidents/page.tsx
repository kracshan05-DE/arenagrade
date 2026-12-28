'use client'

// Incidents that need attention (failed jobs, payment problems, alerts).
// Repeats of the same problem are grouped; resolve a group once it is fixed.
import { useCallback, useEffect, useState } from 'react'
import { supabase } from '@/lib/supabase'

interface Incident {
  id: number
  severity: string
  category: string
  event: string
  correlation_id: string | null
  details: Record<string, unknown>
  created_at: string
}
interface Group { key: string; severity: string; category: string; event: string; items: Incident[] }

const SEVERITY_STYLE: Record<string, { bg: string; fg: string }> = {
  critical: { bg: '#FEE2E2', fg: '#991B1B' },
  error: { bg: '#FFEDD5', fg: '#9A3412' },
  warning: { bg: '#FEF9C3', fg: '#854D0E' },
  info: { bg: '#E0F2FE', fg: '#075985' },
}
const fmt = (iso: string) => new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Colombo', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })

async function fetchGroups(): Promise<{ groups: Group[]; error: boolean }> {
  const { data, error } = await supabase.from('app_events')
    .select('id, severity, category, event, correlation_id, details, created_at')
    .eq('requires_action', true).is('resolved_at', null)
    .order('created_at', { ascending: false }).limit(1000)
  if (error) return { groups: [], error: true }
  const map = new Map<string, Group>()
  for (const e of (data ?? []) as Incident[]) {
    const key = `${e.severity}|${e.category}|${e.event}`
    const g = map.get(key) ?? { key, severity: e.severity, category: e.category, event: e.event, items: [] }
    g.items.push(e)
    map.set(key, g)
  }
  return { groups: [...map.values()], error: false }
}

export default function IncidentsPage() {
  const [groups, setGroups] = useState<Group[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState('')

  const load = useCallback(() => fetchGroups().then(({ groups: g, error }) => {
    setGroups(g)
    if (error) setMessage('Could not load incidents.')
    setLoading(false)
  }), [])

  useEffect(() => {
    let alive = true
    fetchGroups().then(({ groups: g, error }) => {
      if (!alive) return
      setGroups(g)
      if (error) setMessage('Could not load incidents.')
      setLoading(false)
    })
    return () => { alive = false }
  }, [])

  const resolve = async (g: Group) => {
    if (!window.confirm(`Mark ${g.items.length} "${g.event}" incident(s) as resolved? Only do this once the cause is fixed.`)) return
    setBusy(g.key); setMessage('')
    const { data, error } = await supabase.rpc('admin_resolve_incidents', { p_ids: g.items.map((i) => i.id) })
    setBusy(null)
    if (error) { setMessage('Could not resolve: ' + error.message); return }
    setMessage(`${data} incident(s) resolved.`)
    await load()
  }

  const total = groups.reduce((n, g) => n + g.items.length, 0)

  return (
    <div>
      <h1 style={{ fontSize: '20px', fontWeight: 700, color: '#0F172A', margin: '0 0 4px' }}>Incidents</h1>
      <p style={{ fontSize: '13px', color: '#64748B', margin: '0 0 18px' }}>
        Problems that need a person: failed scheduled jobs, payment issues and failed alerts. Repeats are grouped. Resolve a group after fixing its cause; the daily report stops listing it.
      </p>
      {message && <p role="status" style={{ fontSize: '13px', color: '#0F172A', background: '#F1F5F9', borderRadius: '8px', padding: '10px 12px', margin: '0 0 14px' }}>{message}</p>}
      {loading ? <p style={{ fontSize: '14px', color: '#64748B' }}>Loading…</p>
        : total === 0 ? (
          <div style={{ background: '#ECFDF5', border: '0.5px solid #6EE7B7', borderRadius: '12px', padding: '20px' }}>
            <p style={{ margin: 0, fontSize: '14px', color: '#065F46', fontWeight: 600 }}>No open incidents.</p>
          </div>
        ) : (
          <div style={{ display: 'grid', gap: '12px' }}>
            {groups.map((g) => {
              const st = SEVERITY_STYLE[g.severity] ?? SEVERITY_STYLE.info
              const newest = g.items[0], oldest = g.items[g.items.length - 1]
              const error = typeof newest.details?.error === 'string' ? newest.details.error : null
              return (
                <section key={g.key} style={{ background: '#fff', border: '0.5px solid #E2E8F0', borderRadius: '12px', padding: '16px 18px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap', alignItems: 'flex-start' }}>
                    <div>
                      <span style={{ fontSize: '11px', fontWeight: 700, background: st.bg, color: st.fg, padding: '2px 8px', borderRadius: '20px', textTransform: 'uppercase' }}>{g.severity}</span>
                      <h2 style={{ fontSize: '15px', fontWeight: 700, color: '#0F172A', margin: '8px 0 2px' }}>{g.event.replace(/_/g, ' ')} × {g.items.length}</h2>
                      <p style={{ fontSize: '12px', color: '#64748B', margin: 0 }}>
                        {g.category} · {g.items.length > 1 ? `${fmt(oldest.created_at)} → ${fmt(newest.created_at)}` : fmt(newest.created_at)}
                      </p>
                      {error && <p style={{ fontSize: '12px', color: '#334155', margin: '6px 0 0', fontFamily: 'ui-monospace, monospace', wordBreak: 'break-word' }}>Latest error: {error.slice(0, 200)}</p>}
                      {newest.correlation_id && <p style={{ fontSize: '12px', color: '#64748B', margin: '4px 0 0' }}>Latest reference: {newest.correlation_id}</p>}
                    </div>
                    <button onClick={() => resolve(g)} disabled={busy === g.key} className="ag-tap"
                      style={{ background: 'var(--ag-primary)', color: '#fff', border: 'none', borderRadius: '8px', padding: '8px 14px', fontSize: '13px', fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                      {busy === g.key ? 'Resolving…' : `Mark ${g.items.length > 1 ? 'all ' : ''}resolved`}
                    </button>
                  </div>
                </section>
              )
            })}
          </div>
        )}
    </div>
  )
}
