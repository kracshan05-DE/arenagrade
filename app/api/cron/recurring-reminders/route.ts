import { db } from '@/lib/server/db'
import { env } from '@/lib/server/env'
import { correlationId, json } from '@/lib/server/http'
import { sendSms } from '@/lib/server/notify/sms'
import { sms } from '@/lib/server/notify/templates'
import { recordEvent } from '@/lib/server/alerts'
import { log } from '@/lib/server/log'
import { cronAuthorized } from '@/lib/server/cronAuth'

export const maxDuration = 60

interface Due {
  recurring_id: string; occurrence_date: string; company_name: string; court_name: string
  start_time: string; end_time: string; amount_lkr: string | number
}

// GET /api/cron/recurring-reminders (Vercel Cron, every 5 minutes).
// SMS the admin about each priced recurring session that is still unpaid and
// starts within the next hour. One SMS per session: the notification log key
// is the session, so repeated or overlapping runs never send it twice. A run
// that is missed is caught up by the next one while the session has not started.
export async function GET(req: Request) {
  const cid = correlationId(req)
  if (!cronAuthorized(req)) return new Response('Unauthorized', { status: 401 })
  try {
    const due = await db().rpcAsService<Due[]>('recurring_payment_reminders_due', { p_minutes: 60 })
    const to = env.adminPhone()
    let sent = 0
    for (const d of due ?? []) {
      const r = await sendSms({
        template: 'recurring_unpaid_admin', to,
        body: sms.recurringUnpaid({ name: d.company_name, court: d.court_name, date: d.occurrence_date, start: d.start_time, end: d.end_time, amount: d.amount_lkr }),
        idempotencyKey: `sms:recurring_unpaid:${d.recurring_id}:${d.occurrence_date}`,
        relatedType: 'recurring_booking', relatedId: d.recurring_id,
      })
      if (r.status === 'accepted') sent++
    }
    return json({ due: due?.length ?? 0, sent })
  } catch (e) {
    log('error', 'recurring_reminders_failed', { cid, error: (e as Error).message })
    await recordEvent({ severity: 'error', category: 'scheduled_job', event: 'recurring_reminders_failed', correlationId: cid, details: { error: (e as Error).message } })
    return json({ error: 'failed' }, 500)
  }
}
