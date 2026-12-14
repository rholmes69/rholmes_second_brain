/**
 * Finds Microsoft 365 Business Basic license holders with no recorded
 * activity (Exchange/OneDrive/SharePoint/Teams) in the last N days --
 * candidates for license reclamation.
 *
 * Uses Microsoft Graph's Office 365 usage reports
 * (getOffice365ActiveUserDetail) rather than the /users signInActivity
 * property -- verified live 2026-08-19 that signInActivity requires Azure
 * AD/Entra ID Premium P1/P2 licensing on the tenant (a separate product
 * from M365 Business Basic, which this tenant doesn't have --
 * Authentication_RequestFromNonPremiumTenantOrB2CTenant). The usage
 * reports API is available on standard M365 plans and arguably gives a
 * better signal anyway: it's each user's actual last activity across
 * licensed services, not just whether they signed in.
 *
 * Report-only, deliberately: this module has no license-modification
 * capability at all, not even as an unused code path -- see the tool's own
 * description in claude-agent.ts for why. Separate, dedicated Entra app
 * registration from email-client.ts (Graph permission: Reports.Read.All),
 * same "one credential per purpose" reasoning used throughout this app.
 */

// The report's "Assigned Products" column lists friendly product names, not
// SKU part numbers (unlike subscribedSkus/assignedLicenses) -- match
// case-insensitively on this substring rather than assume Microsoft's exact
// casing/wording for the full product name.
const BUSINESS_BASIC_PRODUCT_NAME_HINT = 'BUSINESS BASIC'

export interface UnusedLicenseCandidate {
  displayName: string
  email: string
  lastActivity: string | null // date string as reported by Graph, or null if never recorded
  daysSinceLastActivity: number | null // null if no activity ever recorded
}

export interface LicenseAuditResult {
  totalBusinessBasicAssigned: number
  candidates: UnusedLicenseCandidate[]
  cutoffDays: number
}

export interface LicenseAuditor {
  findUnusedLicenses: (cutoffDays: number) => Promise<LicenseAuditResult>
}

interface TokenCache {
  accessToken: string
  expiresAt: number // epoch ms
}

export function createLicenseAuditor(tenantId: string, clientId: string, clientSecret: string): LicenseAuditor {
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

  async function fetchActiveUserDetailCsv(token: string): Promise<string> {
    // period=D180 -- the widest available window (Graph only accepts
    // D7/D30/D90/D180), so "Last Activity Date" has the best chance of
    // being populated even for long-inactive accounts. The actual
    // cutoffDays comparison happens in code below, independent of which
    // fixed period was requested here.
    const response = await fetch(
      "https://graph.microsoft.com/v1.0/reports/getOffice365ActiveUserDetail(period='D180')",
      { headers: { Authorization: `Bearer ${token}` } }
    )
    if (!response.ok) {
      throw new Error(`Microsoft Graph usage report request failed: ${response.status} ${await response.text()}`)
    }
    return response.text() // this endpoint returns CSV, not JSON
  }

  return {
    async findUnusedLicenses(cutoffDays) {
      const token = await getAccessToken()
      const csv = await fetchActiveUserDetailCsv(token)
      const rows = parseCsv(csv)
      if (rows.length === 0) return { totalBusinessBasicAssigned: 0, candidates: [], cutoffDays }

      const header = rows[0]
      const col = (name: string): number => {
        const i = header.findIndex((h) => h.trim().toLowerCase() === name.toLowerCase())
        if (i === -1) {
          throw new Error(`Expected column "${name}" not found in usage report (got: ${header.join(', ')})`)
        }
        return i
      }

      const idxDisplayName = col('Display Name')
      const idxUpn = col('User Principal Name')
      const idxAssignedProducts = col('Assigned Products')
      // There's no single consolidated "Last Activity Date" column in this
      // report -- verified live 2026-08-19 -- only six per-service ones.
      // "Last activity" here is the most recent (max) of whichever of these
      // are populated for a given user; empty ones (a service they were
      // never assigned/never touched) are simply ignored, not treated as 0.
      const activityColumns = [
        'Exchange Last Activity Date',
        'OneDrive Last Activity Date',
        'SharePoint Last Activity Date',
        'Skype For Business Last Activity Date',
        'Yammer Last Activity Date',
        'Teams Last Activity Date'
      ].map(col)
      const maxIdx = Math.max(idxDisplayName, idxUpn, idxAssignedProducts, ...activityColumns)

      const now = Date.now()
      const cutoffMs = cutoffDays * 24 * 60 * 60 * 1000
      let totalAssigned = 0
      const candidates: UnusedLicenseCandidate[] = []

      for (const row of rows.slice(1)) {
        if (row.length <= maxIdx) continue // malformed/short row -- skip rather than throw on one bad line
        const assignedProducts = row[idxAssignedProducts] ?? ''
        if (!assignedProducts.toUpperCase().includes(BUSINESS_BASIC_PRODUCT_NAME_HINT)) continue

        totalAssigned++
        let mostRecentTime: number | null = null
        let mostRecentRaw: string | null = null
        for (const idx of activityColumns) {
          const raw = row[idx]?.trim()
          if (!raw) continue
          const t = new Date(raw).getTime()
          if (Number.isNaN(t)) continue
          if (mostRecentTime === null || t > mostRecentTime) {
            mostRecentTime = t
            mostRecentRaw = raw
          }
        }
        const lastActivity = mostRecentRaw
        const daysSince = mostRecentTime !== null ? Math.floor((now - mostRecentTime) / 86_400_000) : null
        const isStale = mostRecentTime === null || now - mostRecentTime > cutoffMs

        if (isStale) {
          candidates.push({
            displayName: row[idxDisplayName],
            email: row[idxUpn],
            lastActivity,
            daysSinceLastActivity: daysSince
          })
        }
      }

      // Longest-inactive first -- never-active accounts (null) sort to the
      // very top, arguably the strongest reclamation candidates.
      candidates.sort((a, b) => (b.daysSinceLastActivity ?? Infinity) - (a.daysSinceLastActivity ?? Infinity))

      return { totalBusinessBasicAssigned: totalAssigned, candidates, cutoffDays }
    }
  }
}

/**
 * Minimal RFC4180-ish CSV parser -- handles quoted fields (including
 * embedded commas and escaped "" quotes), sufficient for Graph's usage
 * report export without pulling in a dependency for one small parsing job.
 */
function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += c
      }
    } else if (c === '"') {
      inQuotes = true
    } else if (c === ',') {
      row.push(field)
      field = ''
    } else if (c === '\r') {
      // skip -- CRLF line endings are handled by the \n branch below
    } else if (c === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else {
      field += c
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows.filter((r) => r.length > 1 || (r.length === 1 && r[0] !== ''))
}
