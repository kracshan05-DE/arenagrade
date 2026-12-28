import { ARENA_RULES, RULES_TAGLINE } from '@/lib/arenaRules'

/** Numbered arena rules. `compact` folds them under a summary line. */
export default function ArenaRules({ compact = false }: { compact?: boolean }) {
  const list = (
    <ol style={{ margin: 0, paddingLeft: '20px', display: 'grid', gap: '8px' }}>
      {ARENA_RULES.map((r) => (
        <li key={r.title} style={{ fontSize: '14px', color: '#334155', lineHeight: 1.5 }}>
          <strong style={{ color: '#0F172A' }}>{r.title}.</strong> {r.text}
        </li>
      ))}
    </ol>
  )
  if (!compact) return list
  return (
    <details>
      <summary style={{ cursor: 'pointer', fontSize: '14px', fontWeight: 600, color: 'var(--ag-primary)' }}>
        Read the {ARENA_RULES.length} arena rules before you book
      </summary>
      <p style={{ fontSize: '12px', fontWeight: 700, letterSpacing: '0.06em', color: '#64748B', margin: '10px 0 8px' }}>{RULES_TAGLINE.toUpperCase()}</p>
      {list}
    </details>
  )
}
