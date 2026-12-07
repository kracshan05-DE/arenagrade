// Display-only slot availability. The database re-checks everything when a
// slot is held; these rules only decide what the court page offers.
//
// Rules (same as hold_slots):
// - A slot that has started cannot be booked.
// - An expired hold is free again.
// - The full court is unavailable while either half is booked, held or blocked.
// - A half court is unavailable while the full court is booked, held or blocked.

export interface SlotLite {
  id: string
  slot_date: string
  start_time: string
  end_time: string
  court_type: string
  status: string
  price_lkr: number
  lock_expires_at: string | null
}

export type Effective = 'available' | 'locked' | 'booked' | 'blocked' | 'na'

export const hasStarted = (s: Pick<SlotLite, 'slot_date' | 'start_time'>, now: number) =>
  new Date(`${s.slot_date}T${s.start_time.slice(0, 8)}+05:30`).getTime() <= now

/** Status of the row itself: expired holds are free, started slots are 'na'. */
export function liveStatus(s: SlotLite | undefined, now: number): Effective {
  if (!s) return 'na'
  if (s.status === 'locked' && s.lock_expires_at && new Date(s.lock_expires_at).getTime() <= now) return hasStarted(s, now) ? 'na' : 'available'
  if (s.status === 'available' && hasStarted(s, now)) return 'na'
  return (['available', 'locked', 'booked', 'blocked'].includes(s.status) ? s.status : 'na') as Effective
}

const occupiedStatus = (st: Effective) => st === 'booked' || st === 'locked' || st === 'blocked'

/** Index slots by "date|start" so a slot can find the other court types at the same time. */
export function indexByTime(slots: SlotLite[]) {
  const m = new Map<string, Partial<Record<string, SlotLite>>>()
  for (const s of slots) {
    const k = `${s.slot_date}|${s.start_time}`
    const g = m.get(k) ?? {}
    g[s.court_type] = s
    m.set(k, g)
  }
  return m
}

/** Status after the full/half interaction rules. */
export function effectiveStatus(s: SlotLite, index: ReturnType<typeof indexByTime>, now: number): Effective {
  const own = liveStatus(s, now)
  if (own !== 'available') return own
  const g = index.get(`${s.slot_date}|${s.start_time}`) ?? {}
  if (s.court_type === 'full_court') {
    if (occupiedStatus(liveStatus(g.half_a, now)) || occupiedStatus(liveStatus(g.half_b, now))) return 'na'
  } else if (occupiedStatus(liveStatus(g.full_court, now))) {
    return 'na'
  }
  return 'available'
}

/** Dates (YYYY-MM-DD) with at least one slot a customer could book now. */
export function bookableDates(slots: SlotLite[], now: number) {
  const index = indexByTime(slots)
  const out = new Set<string>()
  for (const s of slots) if (!out.has(s.slot_date) && effectiveStatus(s, index, now) === 'available') out.add(s.slot_date)
  return out
}

/**
 * Consecutive runs of one court type starting at each slot. A run of n hours
 * is offered only when every hour is available and the hours touch.
 */
export function runFrom(ordered: SlotLite[], i: number, hours: number, index: ReturnType<typeof indexByTime>, now: number) {
  const run = ordered.slice(i, i + hours)
  if (run.length < hours) return null
  for (let k = 1; k < run.length; k++) if (run[k].start_time !== run[k - 1].end_time) return null
  return run.every((s) => effectiveStatus(s, index, now) === 'available') ? run : null
}
