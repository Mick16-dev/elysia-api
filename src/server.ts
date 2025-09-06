import { Elysia } from 'elysia'
import { z } from 'zod'
import IcalExpander from 'ical-expander'
import { DateTime, Interval } from 'luxon'

/** ---------- helpers ---------- */
const sanitizeIcs = (u: string) =>
  u.trim().replace(/\r/g, '').replace(/\n/g, '').replace(/^webcal:\/\//i, 'https://')

type CacheEntry = { body: string; fetchedAt: number }
const ICS_CACHE = new Map<string, CacheEntry>()
const TTL_MS = 5 * 60 * 1000 // 5 minutes

async function fetchIcs(icsUrl: string): Promise<string> {
  const now = Date.now()
  const hit = ICS_CACHE.get(icsUrl)
  if (hit && now - hit.fetchedAt < TTL_MS) return hit.body

  const res = await fetch(icsUrl, { redirect: 'follow' })
  if (!res.ok) throw new Error(`fetch_ics_${res.status}`)
  const text = await res.text()
  ICS_CACHE.set(icsUrl, { body: text, fetchedAt: now })
  return text
}

const overlaps = (a: Interval, b: Interval) => {
  const x = a.intersection(b)
  return !!x && x.length('minutes') > 0
}

/** ---------- validation ---------- */
const Body = z.object({
  venue_name: z.string().min(1),
  venue_url: z.string().min(1),
  ics_url: z.string().url(),
  date_from: z.string().min(1), // ISO-like
  date_to: z.string().min(1),
  timezone: z.string().min(1)
})

/** ---------- app ---------- */
const app = new Elysia()

// Optional bearer auth via API_KEY env
app.onBeforeHandle(({ request, set }) => {
  const key = process.env.API_KEY
  if (!key) return
  const got = request.headers.get('authorization') ?? ''
  if (got !== `Bearer ${key}`) {
    set.status = 401
    return { ok: false, error: 'unauthorized' }
  }
})

app.get('/health', () => ({ ok: true }))

app.post('/check-availability', async ({ body, set }) => {
  try {
    const b = Body.parse(body)

    const tz = b.timezone
    const reqStart = DateTime.fromISO(b.date_from, { zone: tz })
    const reqEnd   = DateTime.fromISO(b.date_to,   { zone: tz })
    if (!reqStart.isValid || !reqEnd.isValid || reqEnd <= reqStart) {
      set.status = 400
      return { ok: false, error: 'invalid_date_range' }
    }
    const reqInterval = Interval.fromDateTimes(reqStart, reqEnd)

    const icsUrl = sanitizeIcs(b.ics_url)
    const ics = await fetchIcs(icsUrl)

    const expander = new IcalExpander({ ics, maxIterations: 4000 })
    // pad by a day to catch edge recurrences
    const { events, occurrences } = expander.between(
      reqStart.minus({ days: 1 }).toJSDate(),
      reqEnd.plus({ days: 1 }).toJSDate()
    )

    const conflicts: Array<{ title: string; start: string; end: string; allDay: boolean; location?: string }> = []

    const pushIfOverlap = (title: string, sDate: Date, eDate: Date, isAllDay: boolean, location?: string) => {
      let s = DateTime.fromJSDate(sDate).setZone(tz)
      let e = DateTime.fromJSDate(eDate).setZone(tz)

      // all-day events: block the whole local day
      if (isAllDay) {
        s = s.startOf('day')
        e = e.startOf('day')
        if (+e <= +s) e = s.plus({ days: 1 })
      }

      const ev = Interval.fromDateTimes(s, e)
      if (overlaps(ev, reqInterval)) {
        conflicts.push({
          title,
          start: s.toISO(),
          end: e.toISO(),
          allDay: isAllDay,
          location
        })
      }
    }

    // Non-recurring
    for (const ev of events) {
      const isAllDay = !!(ev?.startDate?.isDate) || !!(ev?.endDate?.isDate)
      const title = ev.summary || ev?.item?.summary || 'Event'
      const loc = ev.location || ev?.item?.location
      const s: Date = ev.startDate?.toJSDate?.() ?? ev.startDate
      const e: Date = ev.endDate?.toJSDate?.() ?? ev.endDate
      if (s && e) pushIfOverlap(title, s, e, isAllDay, loc)
    }

    // Recurring occurrences
    for (const occ of occurrences) {
      const comp = occ.item
      const title = comp?.summary || 'Event'
      const loc = comp?.location
      const isAllDay = !!(occ.startDate?.isDate) || !!(occ.endDate?.isDate)
      const s: Date = occ.startDate?.toJSDate?.() ?? occ.startDate
      const e: Date = occ.endDate?.toJSDate?.() ?? occ.endDate
      if (s && e) pushIfOverlap(title, s, e, isAllDay, loc)
    }

    // dedupe + sort
    const keyOf = (c: typeof conflicts[number]) => `${c.title}|${c.start}|${c.end}`
    const seen = new Set<string>()
    const unique = conflicts.filter(c => {
      const k = keyOf(c); if (seen.has(k)) return false; seen.add(k); return true
    }).sort((a, b) => (a.start < b.start ? -1 : 1))

    const available = unique.length === 0

    return {
      ok: true,
      available,
      requested: { from: reqStart.toISO(), to: reqEnd.toISO(), timezone: tz },
      conflicts: unique
    }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'internal_error' }
  }
})

const port = Number(process.env.PORT ?? 8000)
app.listen(port)
console.log(`Elysia on :${port}`)
