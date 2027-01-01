import { timingSafeEqual } from 'node:crypto'
import { env } from './env'

/** Vercel Cron sends "Authorization: Bearer $CRON_SECRET". */
export function cronAuthorized(req: Request) {
  const secret = env.cronSecret()
  if (!secret || secret.length < 16) return false
  const got = Buffer.from(req.headers.get('authorization') ?? '')
  const want = Buffer.from(`Bearer ${secret}`)
  return got.length === want.length && timingSafeEqual(got, want)
}
