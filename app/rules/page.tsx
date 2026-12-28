import type { Metadata } from 'next'
import Navbar from '@/components/Navbar'
import ArenaRules from '@/components/ArenaRules'
import { RULES_TAGLINE } from '@/lib/arenaRules'

export const metadata: Metadata = {
  title: 'Arena rules',
  description: 'Rules every player and visitor agrees to before booking a court at ArenaGrade.',
}

export default function RulesPage() {
  return (
    <main style={{ minHeight: '100vh', background: '#F8FAFC', fontFamily: 'system-ui, sans-serif' }}>
      <Navbar />
      <div style={{ maxWidth: '720px', margin: '0 auto', padding: '32px 16px 56px' }}>
        <p style={{ fontSize: '12px', fontWeight: 700, letterSpacing: '0.1em', color: 'var(--ag-primary)', margin: '0 0 6px' }}>ARENA RULES AND REGULATIONS</p>
        <h1 style={{ fontSize: '26px', fontWeight: 800, color: 'var(--ag-primary-deep)', margin: '0 0 20px' }}>{RULES_TAGLINE}</h1>
        <div style={{ background: '#fff', border: '0.5px solid #E2E8F0', borderRadius: '14px', padding: '22px 24px' }}>
          <ArenaRules />
        </div>
        <p style={{ fontSize: '13px', color: '#475569', margin: '16px 0 0', lineHeight: 1.6 }}>
          By booking a court you agree to these rules. Questions: <a href="mailto:info@arenagrade.lk" style={{ color: 'var(--ag-primary)' }}>info@arenagrade.lk</a>
        </p>
      </div>
    </main>
  )
}
