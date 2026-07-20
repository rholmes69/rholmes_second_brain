import { CloudAdapter, ConfigurationBotFrameworkAuthentication, ConfigurationServiceClientCredentialFactory } from 'botbuilder'
import { TeamsConfig } from './config'

/**
 * Builds the Bot Framework CloudAdapter. When TEAMS_BOT_APP_ID is blank
 * (local Emulator testing before any real Azure resource exists),
 * ConfigurationServiceClientCredentialFactory runs in its own unauthenticated
 * mode -- verified directly against the installed botframework-connector
 * package: isAuthenticationDisabled() checks specifically whether the app id
 * itself is nil/empty, not the password.
 */
export function createTeamsAdapter(config: TeamsConfig): CloudAdapter {
  const credentialsFactory = new ConfigurationServiceClientCredentialFactory({
    MicrosoftAppId: config.TEAMS_BOT_APP_ID,
    MicrosoftAppPassword: config.TEAMS_BOT_APP_PASSWORD,
    MicrosoftAppType: config.TEAMS_BOT_TENANT_ID ? 'SingleTenant' : undefined,
    MicrosoftAppTenantId: config.TEAMS_BOT_TENANT_ID
  })

  const botFrameworkAuthentication = new ConfigurationBotFrameworkAuthentication(
    { MicrosoftAppTenantId: config.TEAMS_BOT_TENANT_ID },
    credentialsFactory
  )

  const adapter = new CloudAdapter(botFrameworkAuthentication)

  adapter.onTurnError = async (context, error) => {
    console.error('Teams turn error:', error)
    try {
      await context.sendActivity('Sorry, something went wrong on my end.')
    } catch (sendError) {
      console.error('Failed to send Teams error reply:', sendError)
    }
  }

  return adapter
}
