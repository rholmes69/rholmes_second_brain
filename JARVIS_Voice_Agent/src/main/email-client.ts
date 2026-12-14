/**
 * Sends email as ithelpdesk@deltahealthcenter.org via Microsoft Graph's
 * application-only Mail.Send permission (client-credentials OAuth2 flow) --
 * a separate, dedicated Entra app registration from every other integration
 * in this app (ticketing, Teams), same "one credential per purpose"
 * reasoning used throughout. The app is restricted, via an Exchange
 * Application Access Policy configured outside this codebase, to only ever
 * send as this one mailbox -- verified live 2026-08-19
 * (Test-ApplicationAccessPolicy: Granted for ithelpdesk@, implicitly Denied
 * for every other mailbox in the tenant). This module has no awareness of
 * that restriction; it's enforced entirely on Microsoft's side.
 */

export interface EmailClient {
  sendMail: (to: string[], subject: string, body: string, cc?: string[]) => Promise<void>
}

interface TokenCache {
  accessToken: string
  expiresAt: number // epoch ms
}

export function createEmailClient(
  tenantId: string,
  clientId: string,
  clientSecret: string,
  senderAddress: string
): EmailClient {
  let cached: TokenCache | undefined

  async function getAccessToken(): Promise<string> {
    // 60s safety margin so a token that's about to expire mid-request gets
    // refreshed proactively instead of failing partway through a send.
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
    async sendMail(to, subject, body, cc) {
      const token = await getAccessToken()
      const payload = {
        message: {
          subject,
          body: { contentType: 'Text', content: body },
          toRecipients: to.map((address) => ({ emailAddress: { address } })),
          ccRecipients: (cc ?? []).map((address) => ({ emailAddress: { address } }))
        },
        saveToSentItems: true
      }
      const response = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(senderAddress)}/sendMail`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload)
      })
      if (!response.ok) {
        throw new Error(`Microsoft Graph sendMail failed: ${response.status} ${await response.text()}`)
      }
    }
  }
}
