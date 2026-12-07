import type { Metadata } from 'next'

type Props = { params: Promise<{ id: string }>; children: React.ReactNode }

/** "St. Mary's Basketball Court | ArenaGrade", looked up with the public (anon) key. */
export async function generateMetadata({ params }: Omit<Props, 'children'>): Promise<Metadata> {
  const { id } = await params
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  const fallback: Metadata = { title: 'Book a court' }
  if (!url || !key || !/^[0-9a-f-]{36}$/i.test(id)) return fallback
  try {
    const res = await fetch(`${url}/rest/v1/courts?id=eq.${id}&is_active=eq.true&select=name,description`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` }, next: { revalidate: 3600 },
    })
    const [court] = res.ok ? ((await res.json()) as { name: string; description: string | null }[]) : []
    if (!court) return fallback
    const description = court.description?.trim().slice(0, 160) || `Check live availability and book ${court.name} online.`
    return { title: court.name, description, openGraph: { title: `${court.name} | ArenaGrade`, description } }
  } catch {
    return fallback
  }
}

export default function CourtLayout({ children }: { children: React.ReactNode }) {
  return children
}
