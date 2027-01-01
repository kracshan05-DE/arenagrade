import { db } from '@/lib/server/db'
import { env } from '@/lib/server/env'
import { authenticate, correlationId, json, readJson, sameOrigin, unauthorized, dbErrorResponse } from '@/lib/server/http'
import { sendSms } from '@/lib/server/notify/sms'
import { recurringPaymentReminder } from '@/lib/server/notify/templates'
import { normalizeSriLankanMobile } from '@/lib/phone'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DAY = /^\d{4}-\d{2}-\d{2}$/
const CHANNELS = new Set(['sms', 'whatsapp', 'copy'])

interface Facts {
  company_name: string; contact_name: string | null; contact_phone: string | null; court_name: string
  date: string; start_time: string; end_time: string; amount_lkr: number; reminder_count: number
}

// POST /api/admin/recurring-reminder  { recurring_id, date, channel: 'sms' | 'whatsapp' | 'copy' }
// Builds the client's payment reminder for one unpaid recurring session.
//  - sms: sends it now from "ArenaGrade" and records it.
//  - whatsapp / copy: returns the text (and a wa.me link) and records it; the
//    admin presses send in WhatsApp or pastes it.
// Admin rights and "is it unpaid" are checked by the database.
export async function POST(req: Request) {
  const cid = correlationId(req)
  if (!sameOrigin(req, env.siteUrl())) return json({ error: 'forbidden' }, 403)
  const auth = await authenticate(req)
  if (!auth) return unauthorized()
  const body = await readJson<{ recurring_id?: unknown; date?: unknown; channel?: unknown }>(req)
  const id = typeof body?.recurring_id === 'string' ? body.recurring_id : ''
  const date = typeof body?.date === 'string' ? body.date : ''
  const channel = typeof body?.channel === 'string' ? body.channel : ''
  if (!UUID.test(id) || !DAY.test(date) || !CHANNELS.has(channel)) return json({ error: 'invalid_input' }, 400)

  const bank = env.paymentBankDetails()
  if (!bank) return json({ error: 'bank_details_not_set' }, 503)

  const errors = { forbidden: 403, recurring_not_found: 404, not_an_occurrence: 400, no_charge: 409, already_paid: 409, no_contact_phone: 400, invalid_channel: 400 }
  let f: Facts
  try {
    f = await db().rpcAsUser<Facts>(auth.token, 'admin_recurring_reminder', { p_recurring_id: id, p_date: date, p_channel: channel, p_log: false })
  } catch (e) {
    return dbErrorResponse(e, cid, errors)
  }

  const phone = normalizeSriLankanMobile(f.contact_phone ?? '')
  if (channel !== 'copy' && !phone) return json({ error: 'invalid_contact_phone' }, 400)
  const slip = normalizeSriLankanMobile(env.paymentSlipWhatsapp() ?? '')
  const message = recurringPaymentReminder({
    name: f.contact_name || f.company_name, court: f.court_name, date: f.date, start: f.start_time, end: f.end_time,
    amount: f.amount_lkr, bank, slipTo: slip?.local ?? null,
  })

  if (channel === 'sms') {
    // Same session within 10 minutes = same key, so a double click sends one SMS.
    const bucket = Math.floor(Date.now() / 600_000)
    const r = await sendSms({
      template: 'recurring_payment_reminder', to: phone!.local, body: message,
      idempotencyKey: `sms:recurring_client:${id}:${date}:${bucket}`, relatedType: 'recurring_booking', relatedId: id,
    })
    if (r.status === 'failed') return json({ error: 'sms_failed' }, 502)
    if (r.status === 'skipped') {
      if (r.reason === 'duplicate') return json({ error: 'sms_already_sent' }, 409)
      if (r.reason === 'invalid_number') return json({ error: 'invalid_contact_phone' }, 400)
      return json({ error: 'sms_not_configured' }, 503)
    }
  }

  try {
    const logged = await db().rpcAsUser<Facts>(auth.token, 'admin_recurring_reminder', { p_recurring_id: id, p_date: date, p_channel: channel, p_log: true })
    return json({
      ok: true, channel, message, reminder_count: logged.reminder_count,
      whatsapp_url: channel === 'whatsapp' && phone ? `https://wa.me/${phone.international}?text=${encodeURIComponent(message)}` : null,
    })
  } catch (e) {
    return dbErrorResponse(e, cid, errors)
  }
}
