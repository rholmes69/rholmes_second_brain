import { ActivityTypes, TeamsActivityHandler, TurnContext } from 'botbuilder'
import { TeamsConversationRegistry } from './teams-conversations'
import { tryFastPaths } from './fast-paths'
import type { SecondBrainAgent } from './second-brain-agent'
import type { MemoryAgent } from './memory-agent'

/**
 * v1 scope: group chat only, silent unless explicitly @mentioned. onMessage
 * is registered via the event-style API (this.onMessage(handler) inside the
 * constructor) -- verified against the installed botbuilder-core package;
 * ActivityHandler/TeamsActivityHandler don't use method-override dispatch.
 */
export function createTeamsHandler(
  registry: TeamsConversationRegistry,
  secondBrain: SecondBrainAgent,
  memory: MemoryAgent
): TeamsActivityHandler {
  const handler = new TeamsActivityHandler()

  handler.onMessage(async (context, next) => {
    const activity = context.activity

    // v1 is explicitly group-chat only -- not 1:1 personal chat, not a Team
    // channel post. Stricter than "any mention present" too -- a group chat
    // message might mention a different participant while the bot is also a
    // member. Anything that doesn't match both: ignore silently, no side effects.
    const isGroupChat = activity.conversation?.conversationType === 'groupChat'
    const mentions = isGroupChat ? TurnContext.getMentions(activity) : []
    const botWasMentioned = mentions.some((mention) => mention.mentioned.id === activity.recipient.id)

    if (isGroupChat && botWasMentioned) {
      try {
        TurnContext.removeRecipientMention(activity) // mutates activity.text, stripping the mention span
        const cleanText = (activity.text ?? '').trim()

        if (!cleanText) {
          await context.sendActivity('Yes? What can I help with?')
        } else {
          // One-shot "working on it" signal -- no HUD transcript exists for
          // Teams turns, and posting one chat message per tool call (the
          // voice channel's onToolCall equivalent) would spam the group
          // chat, so onToolCall is intentionally not wired up here at all.
          await context.sendActivity({ type: ActivityTypes.Typing })

          // Checked first, same as the web channel (see fast-paths.ts) --
          // verified live (2026-08-10) that without this, "what can you do?"
          // sent to Jack in a real Teams group chat got completely
          // misread by the local Ollama fallback as a request to look up
          // the user's own phone extension, then spiraled through half a
          // dozen unproductive tool calls chasing it. Teams has no HUD
          // transcript to show that happening, so a wrong turn here is
          // silent and slow instead of just visibly wrong -- worth
          // shutting the door on for the requests that actually matter.
          const fastPathText = await tryFastPaths(cleanText, secondBrain, memory)
          const responseText = fastPathText ?? (await registry.getAgent(activity.conversation.id).converse(cleanText, undefined))
          await context.sendActivity(responseText)
        }
      } catch (error) {
        // No HUD transcript exists for Teams turns -- console logging here
        // is the only visibility. An intentional v1 gap, not a bug.
        console.error('Teams message handling failed:', error)
        await context.sendActivity('Sorry, something went wrong handling that.')
      }
    }

    await next()
  })

  return handler
}
