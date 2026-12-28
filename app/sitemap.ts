import type { MetadataRoute } from 'next'

const SITE = 'https://www.arenagrade.lk'

// Public pages. Court pages are listed when the court list can be read.
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const pages: MetadataRoute.Sitemap = [
    { url: `${SITE}/`, changeFrequency: 'daily', priority: 1 },
    { url: `${SITE}/rules`, changeFrequency: 'yearly', priority: 0.5 },
    { url: `${SITE}/terms`, changeFrequency: 'yearly', priority: 0.2 },
    { url: `${SITE}/privacy`, changeFrequency: 'yearly', priority: 0.2 },
    { url: `${SITE}/refund-policy`, changeFrequency: 'yearly', priority: 0.2 },
  ]
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!url || !key) return pages
  try {
    const res = await fetch(`${url}/rest/v1/courts?is_active=eq.true&select=id`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` }, next: { revalidate: 3600 },
    })
    const courts = res.ok ? ((await res.json()) as { id: string }[]) : []
    return [...pages, ...courts.map((c) => ({ url: `${SITE}/courts/${c.id}`, changeFrequency: 'daily' as const, priority: 0.8 }))]
  } catch {
    return pages
  }
}
