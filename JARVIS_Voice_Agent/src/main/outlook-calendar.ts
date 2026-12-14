/**
 * Reads rholmes@deltahealthcenter.org's Outlook calendar via Microsoft
 * Graph's application-only Calendars.Read permission (client-credentials
 * OAuth2 flow) -- a separate, dedicated Entra app registration from every
 * other integration in this app (ticketing, email, license audit), same
 * "one credential per purpose" reasoning used throughout. The app is
 * restricted, via an Exchange Application Access Policy configured outside
 * this codebase, to only ever read this one mailbox. Read-only: this
 * module has no event-modification capability at all.
 */

const CENTRAL_TIME_ZONE = 'America/Chicago' // Delta Health Center is entirely in the Mississippi Delta

export interface CalendarEvent {
  subject: string
  start: string // "HH:mm" in Central time, or "All day"
  end: string
  location: string | null
  showAs: string // busy | free | tentative | oof | workingElsewhere
  isAllDay: boolean
}

export interface CalendarClient {
  getEvents: (startYmd: string, endYmd: string) => Promise<CalendarEvent[]>
}

interface TokenCache {
  accessToken: string
  expiresAt: number // epoch ms
}

interface DateParts {
  year: number
  month: number
  day: number
}

/** Today's calendar date as seen in Central time, regardless of what timezone the host server itself is running in. */
export function centralToday(): DateParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: CENTRAL_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date())
  const get = (type: string): number => Number(parts.find((p) => p.type === type)!.value)
  return { year: get('year'), month: get('month'), day: get('day') }
}

/** Pure calendar-date arithmetic (no timezone involved) -- treats the triple as a UTC date purely as a rollover-safe math trick. */
export function addDays(parts: DateParts, days: number): DateParts {
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day))
  d.setUTCDate(d.getUTCDate() + days)
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }
}

export function formatYmd(parts: DateParts): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`
}

export function createCalendarClient(
  tenantId: string,
  clientId: string,
  clientSecret: string,
  mailbox: string
): CalendarClient {
  let cached: TokenCache | undefined

  async function getAccessToken(): Promise<string> {
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached.accessToken

    const response = await fetch(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        scope: 'https://graph.microsoft.com/.default',
        grant_type: 'client_credentials'
      })
    })
    if (!response.ok) {
      throw new Error(`Failed to acquire Microsoft Graph token: ${response.status} ${await response.text()}`)
    }
    const data = (await response.json()) as { access_token: string; expires_in: number }
    cached = { accessToken: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 }
    return cached.accessToken
  }

  return {
    // startYmd/endYmd: "YYYY-MM-DD" in Central time -- the caller (fast
    // path or tool dispatch) is responsible for turning "today"/"tomorrow"/
    // "this week" into concrete dates via centralToday()/addDays() above,
    // so this function itself never has to guess what "today" means.
    async getEvents(startYmd, endYmd) {
      const token = await getAccessToken()
      // The Prefer: outlook.timezone header means both the query's
      // start/endDateTime AND the response's event times are interpreted/
      // returned in Central time -- no UTC conversion needed anywhere here.
      const url =
        `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(mailbox)}/calendarView` +
        `?startDateTime=${startYmd}T00:00:00&endDateTime=${endYmd}T23:59:59` +
        `&$select=subject,start,end,location,isAllDay,showAs,isCancelled&$orderby=start/dateTime&$top=100`
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Prefer: 'outlook.timezone="Central Standard Time"'
        }
      })
      if (!response.ok) {
        throw new Error(`Microsoft Graph calendar request failed: ${response.status} ${await response.text()}`)
      }
      const data = (await response.json()) as {
        value: Array<{
          subject: string
          start: { dateTime: string }
          end: { dateTime: string }
          location?: { displayName?: string }
          isAllDay: boolean
          showAs: string
          isCancelled: boolean
        }>
      }

      const formatTime = (iso: string): string => {
        // Graph returns "2026-08-20T14:00:00.0000000" (no zone suffix,
        // already Central per the Prefer header) -- just pull HH:mm out
        // and format as 12-hour, no timezone math needed.
        const match = iso.match(/T(\d{2}):(\d{2})/)
        if (!match) return iso
        const hour24 = Number(match[1])
        const minute = match[2]
        const period = hour24 >= 12 ? 'PM' : 'AM'
        const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12
        return `${hour12}:${minute} ${period}`
      }

      return data.value
        .filter((e) => !e.isCancelled)
        .map((e) => ({
          subject: e.subject || '(no subject)',
          start: e.isAllDay ? 'All day' : formatTime(e.start.dateTime),
          end: e.isAllDay ? 'All day' : formatTime(e.end.dateTime),
          location: e.location?.displayName || null,
          showAs: e.showAs,
          isAllDay: e.isAllDay
        }))
    }
  }
}
