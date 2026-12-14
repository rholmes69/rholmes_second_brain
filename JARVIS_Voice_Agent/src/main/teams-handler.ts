import { ActivityTypes, TeamsActivityHandler, TeamsInfo, TurnContext } from 'botbuilder'
import { TeamsConversationRegistry } from './teams-conversations'
import { tryFastPaths } from './fast-paths'
import type { SecondBrainAgent } from './second-brain-agent'
import type { MemoryAgent } from './memory-agent'
import type { LicenseAuditor } from './m365-license-audit'
import type { CalendarClient } from './outlook-calendar'
import type { CloudAdapter } from 'botbuilder'
import { TeamsChatStore, KnownPerson, Route, sendProactive } from './teams-chats'
import type { Manager } from './manager-requests'

/**
 * Manager mode, step 1 (2026-12-08): proactive messaging plumbing. Every
 * message saves its chat reference (teams-chats.ts). Approvers (the owner plus
 * TEAMS_APPROVER_EMAILS) get two commands, handled here before the agent sees
 * the message:
 *   "who can you message"            -> lists people Jack can reach
 *   "send a test message to <name>"  -> preview, then sends only after an
 *                                       approver replies "yes" in the same chat
 */
export interface ProactiveDeps {
  adapter: CloudAdapter
  appId: string
  store: TeamsChatStore
  manager?: Manager // step 3: task requests
}

interface PendingSend {
  route: Route
  text: string
  requestedBy: string
  expires: number
}

const PENDING_TTL_MS = 10 * 60 * 1000
const WHO_RE = /^(?:jack[,:]?\s+)?who can you (?:message|reach|contact)\??$/i
const TEST_RE = /^(?:jack[,:]?\s+)?send (?:a )?test message to\s+(.+?)[.!?]*$/i
const YES_RE = /^(?:yes|y|yep|send it|send|confirm|go ahead)[.!]*$/i
const NO_RE = /^(?:no|n|cancel|stop|don'?t send)[.!]*$/i
// Step 2 (2026-12-08): per-chat mode toggle.
const MODE_SET_RE = /^(?:jack[,:]?\s+)?(?:turn\s+|switch\s+)?manager mode\s+(on|off)[.!]*$/i
const MODE_SET_ALT_RE = /^(?:jack[,:]?\s+)?turn (on|off) manager mode[.!]*$/i
const MODE_ASK_RE = /^(?:jack[,:]?\s+)?(?:what|which) mode are you in\??$/i

// Added to every message in a manager-mode chat, ahead of the sender note.
const MANAGER_NOTE =
  '[Manager-mode chat: here you coordinate work on behalf of Roderick Holmes and Davis Hayes Jr. ' +
  'Keep requests to staff short and clear. Never include patient names or any patient or clinical ' +
  'details in anything you write or send.]\n\n'

function describePlace(route: Route): string {
  return route.viaGroup ? 'a group chat they and I are both in (with an @mention)' : 'their 1:1 chat with me'
}

/**
 * Scope: group chat (silent unless explicitly @mentioned) and 1:1 personal
 * chat (no mention needed -- a DM to Jack is already unambiguous about who
 * you're talking to), added 2026-08-17. Not a Team channel post either way.
 * onMessage is registered via the event-style API (this.onMessage(handler)
 * inside the constructor) -- verified against the installed botbuilder-core
 * package; ActivityHandler/TeamsActivityHandler don't use method-override
 * dispatch.
 *
 * Who may talk to Jack (added 2026-11-16): Jack is Roderick's assistant, and
 * before this every Teams sender was treated as Roderick, with his calendar,
 * vault, memory and email tools. Now each sender's email is looked up
 * (TeamsInfo.getMember) and checked against TEAMS_ALLOWED_EMAILS in .env.
 * Anyone not on the list gets a short redirect and nothing else. Allowed
 * senders other than TEAMS_OWNER_EMAIL are named to the agent on every turn
 * so Jack doesn't mistake them for Roderick. Fails closed: if the lookup
 * fails, the sender is treated as not allowed.
 */

// Read when the handler is created (not at import), after .env is loaded.
function loadAccessList(): { owner: string; allowed: Set<string> } {
  const owner = (process.env.TEAMS_OWNER_EMAIL || 'rholmes@deltahealthcenter.org').trim().toLowerCase()
  const allowed = new Set(
    (process.env.TEAMS_ALLOWED_EMAILS || '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean)
  )
  allowed.add(owner)
  return { owner, allowed }
}

const NOT_ALLOWED_REPLY =
  "Hi, I'm Jack, Roderick Holmes's assistant, and I'm not set up to help you directly yet. " +
  'For IT help, please open a ticket in the IT HelpDesk Portal or contact the IT help desk.'

interface Sender {
  email: string
  name: string
}

// Teams user id -> sender. Display names and emails don't change often, and
// this saves a Teams API call on every message.
const senderCache = new Map<string, Sender>()

async function identifySender(context: TurnContext): Promise<Sender | null> {
  const fromId = context.activity.from?.id
  if (!fromId) return null
  const cached = senderCache.get(fromId)
  if (cached) return cached
  try {
    const member = await TeamsInfo.getMember(context, fromId)
    const email = (member.email || member.userPrincipalName || '').trim().toLowerCase()
    if (!email) return null
    const sender = { email, name: member.name || context.activity.from.name || email }
    senderCache.set(fromId, sender)
    return sender
  } catch (error) {
    console.error('Teams sender lookup failed:', error)
    return null
  }
}

// One message at a time per conversation (added 2026-12-07). Each chat has one
// shared agent history; a second message arriving mid tool call used to append
// between a tool_use and its tool_result, and the API then rejected every later
// turn in that chat ("tool_use ids were found without tool_result blocks").
// Each conversation's messages now run in arrival order on a promise chain.
const conversationQueues = new Map<string, Promise<void>>()

function runInOrder(conversationId: string, task: () => Promise<void>): Promise<void> {
  const previous = conversationQueues.get(conversationId) ?? Promise.resolve()
  const run = previous.then(task, task)
  const tail = run.catch(() => undefined)
  conversationQueues.set(conversationId, tail)
  void tail.then(() => {
    if (conversationQueues.get(conversationId) === tail) conversationQueues.delete(conversationId)
  })
  return run
}

// The API's answer when a conversation's history has a tool call with no
// result. Retrying can't fix it, so the conversation is reset instead.
function isBrokenHistoryError(error: unknown): boolean {
  const text = String((error as { message?: string })?.message ?? error)
  return text.includes('tool_use') && text.includes('tool_result')
}

export function createTeamsHandler(
  registry: TeamsConversationRegistry,
  secondBrain: SecondBrainAgent,
  memory: MemoryAgent,
  licenseAudit?: LicenseAuditor,
  calendar?: CalendarClient,
  proactive?: ProactiveDeps
): TeamsActivityHandler {
  const handler = new TeamsActivityHandler()
  const { owner: OWNER_EMAIL, allowed: ALLOWED_EMAILS } = loadAccessList()
  console.log(`Teams access list: ${[...ALLOWED_EMAILS].join(', ')} (owner ${OWNER_EMAIL})`)

  // Owners who may approve outgoing messages (decided 2026-12-07: Roderick and Davis).
  const APPROVERS = new Set(
    [OWNER_EMAIL, ...(process.env.TEAMS_APPROVER_EMAILS || '').split(',')]
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e && ALLOWED_EMAILS.has(e))
  )
  console.log(`Teams approvers: ${[...APPROVERS].join(', ')}${proactive ? '' : ' (proactive messaging off)'}`)

  // One staged message per chat, waiting for an approver's "yes".
  const pending = new Map<string, PendingSend>()

  /** Returns true when the message was a manager command and has been answered. */
  async function handleManagerCommand(
    context: TurnContext,
    text: string,
    sender: { email: string; name: string }
  ): Promise<boolean> {
    const chatId = context.activity.conversation.id
    const isApprover = APPROVERS.has(sender.email)

    // A staged message: only an approver's yes/no settles it. Anything else drops it.
    const staged = pending.get(chatId)
    if (staged) {
      if (Date.now() > staged.expires) {
        pending.delete(chatId)
      } else if (isApprover && YES_RE.test(text)) {
        pending.delete(chatId)
        if (!proactive) return false
        try {
          const id = await sendProactive(proactive.adapter, proactive.appId, staged.route, staged.text)
          console.log(
            `Teams proactive sent: test to ${staged.route.person.email} via ${staged.route.chat.type} ` +
              `chat ${staged.route.chat.id}, requested by ${staged.requestedBy}, approved by ${sender.email} ` +
              `at ${new Date().toISOString()} (message ${id ?? 'n/a'})`
          )
          await context.sendActivity(`Sent to ${staged.route.person.name} in ${describePlace(staged.route)}.`)
        } catch (error) {
          console.error('Teams proactive send failed:', error)
          await context.sendActivity(`I couldn't send it to ${staged.route.person.name}: ${String((error as Error)?.message ?? error)}`)
        }
        return true
      } else if (isApprover && NO_RE.test(text)) {
        pending.delete(chatId)
        await context.sendActivity('OK, not sent.')
        return true
      } else if (isApprover) {
        pending.delete(chatId)
        console.log(`Teams staged test message dropped (new request instead of yes/no) in ${chatId}`)
      }
    }

    // Step 3: an approver's yes/no on a staged task request (code-enforced approval).
    if (proactive?.manager && (await proactive.manager.handleReply(context, chatId, text, sender))) return true

    const modeSet = MODE_SET_RE.exec(text) || MODE_SET_ALT_RE.exec(text)
    if (modeSet) {
      if (!isApprover) {
        await context.sendActivity('Only Roderick or Davis can change my mode.')
        return true
      }
      if (!proactive) {
        await context.sendActivity("Manager mode isn't available: proactive messaging is switched off.")
        return true
      }
      const mode = modeSet[1].toLowerCase() === 'on' ? 'manager' : 'assistant'
      const before = proactive.store.getMode(chatId)
      if (!proactive.store.setMode(chatId, mode, sender.email)) {
        await context.sendActivity("I couldn't save the mode for this chat. Please try again.")
        return true
      }
      console.log(`Teams mode: ${chatId} ${before} -> ${mode} by ${sender.email}`)
      if (mode !== before) registry.reset(chatId) // tools differ between modes
      if (mode === before) {
        await context.sendActivity(`This chat is already in ${mode} mode.`)
      } else if (mode === 'manager') {
        await context.sendActivity(
          "Manager mode is **on** for this chat. I'll coordinate work here on Roderick's and Davis's behalf, " +
            'and nothing goes to anyone without your approval. Other chats stay in assistant mode.'
        )
      } else {
        await context.sendActivity("Manager mode is **off** for this chat. I'm back to being your assistant here.")
      }
      return true
    }

    if (MODE_ASK_RE.test(text)) {
      const mode = proactive ? proactive.store.getMode(chatId) : 'assistant'
      await context.sendActivity(
        mode === 'manager' ? "I'm in **manager mode** in this chat." : "I'm in **assistant mode** in this chat."
      )
      return true
    }

    if (WHO_RE.test(text)) {
      if (!isApprover) return false
      if (!proactive) {
        await context.sendActivity("Proactive messaging isn't switched on.")
        return true
      }
      const people = proactive.store.people()
      if (!people.length) {
        await context.sendActivity("I can't message anyone yet. People need to send me a Teams message once first.")
        return true
      }
      const lines = people.map((p: KnownPerson) => {
        const route = proactive.store.routeTo(p.email)
        return `- ${p.name} (${p.email}): ${route && !route.viaGroup ? '1:1 chat' : 'group chat only'}`
      })
      await context.sendActivity(`I can message:\n${lines.join('\n')}`)
      return true
    }

    const test = TEST_RE.exec(text)
    if (test) {
      if (!isApprover) {
        await context.sendActivity('Only Roderick or Davis can ask me to message someone.')
        return true
      }
      if (!proactive) {
        await context.sendActivity("Proactive messaging isn't switched on.")
        return true
      }
      const query = test[1]
      const matches = proactive.store.find(query)
      if (!matches.length) {
        await context.sendActivity(
          `I can't reach "${query}" yet: they haven't messaged me in Teams. ` +
            'Ask them to send Jack a message once (a 1:1 chat is best), then try again.'
        )
        return true
      }
      if (matches.length > 1) {
        await context.sendActivity(
          `"${query}" matches more than one person: ${matches.map((m) => `${m.name} (${m.email})`).join(', ')}. ` +
            'Use their email address instead.'
        )
        return true
      }
      const route = proactive.store.routeTo(matches[0].email)
      if (!route) {
        await context.sendActivity(`I don't have a chat with ${matches[0].name} I can use.`)
        return true
      }
      const message = `Test message from Jack, sent at ${sender.name}'s request. No reply needed.`
      pending.set(chatId, { route, text: message, requestedBy: sender.email, expires: Date.now() + PENDING_TTL_MS })
      await context.sendActivity(
        `Here's the test message:\n\n**To:** ${route.person.name} (${route.person.email}), in ${describePlace(route)}\n` +
          `**Message:** "${message}"\n\nSend it? Reply **yes** or **no** (expires in 10 minutes).`
      )
      return true
    }

    return false
  }

  // Shared by both the group-chat and personal-chat branches below --
  // fast-paths check, typing indicator, agent converse, reply. The only
  // difference between the two callers is how `text` got extracted
  // (mention-stripped vs. used as-is) and what counts as "in scope" at all.
  async function respondTo(context: TurnContext, text: string): Promise<void> {
    try {
      const sender = await identifySender(context)
      const kind = context.activity.conversation?.conversationType
      if (!sender || !ALLOWED_EMAILS.has(sender.email)) {
        console.log(`Teams message refused: ${sender ? sender.email : 'unknown sender'} (${kind})`)
        await context.sendActivity(NOT_ALLOWED_REPLY)
        return
      }
      const isOwner = sender.email === OWNER_EMAIL
      console.log(`Teams message from ${sender.email} (${kind})`)
      proactive?.store.record(context, sender)

      const cleanText = text.trim()

      if (!cleanText) {
        await context.sendActivity('Yes? What can I help with?')
        return
      }

      // One-shot "working on it" signal -- no HUD transcript exists for
      // Teams turns, and posting one chat message per tool call (the
      // voice channel's onToolCall equivalent) would spam the chat, so
      // onToolCall is intentionally not wired up here at all.
      if (await handleManagerCommand(context, cleanText, sender)) return

      await context.sendActivity({ type: ActivityTypes.Typing })

      // Checked first, same as the web channel (see fast-paths.ts) --
      // verified live (2026-08-10) that without this, "what can you do?"
      // sent to Jack in a real Teams group chat got completely misread by
      // the local Ollama fallback as a request to look up the user's own
      // phone extension, then spiraled through half a dozen unproductive
      // tool calls chasing it. Teams has no HUD transcript to show that
      // happening, so a wrong turn here is silent and slow instead of just
      // visibly wrong -- worth shutting the door on for requests that
      // actually matter.
      // Owner only: fast paths answer "my calendar" etc. as Roderick, with
      // no chance to see who is asking.
      const fastPathText = isOwner
        ? await tryFastPaths(cleanText, secondBrain, memory, licenseAudit, calendar)
        : null

      // Non-owners: say who is speaking on every turn (a group chat can mix
      // speakers), so "me"/"my" isn't read as Roderick.
      const senderText = isOwner
        ? cleanText
        : `[Teams message from ${sender.name} <${sender.email}>. This is NOT Roderick Holmes: ` +
          `address them by name, and read "I", "me" and "my" as them. Roderick's calendar, vault ` +
          `and memory belong to Roderick, not to this person.]\n\n${cleanText}`
      const inManagerMode = proactive?.store.getMode(context.activity.conversation.id) === 'manager'
      const agentText = inManagerMode ? MANAGER_NOTE + senderText : senderText

      proactive?.manager?.beginTurn(context.activity.conversation.id, sender)
      const responseText =
        fastPathText ?? (await registry.getAgent(context.activity.conversation.id).converse(agentText, undefined))
      await context.sendActivity(responseText)
    } catch (error) {
      // No HUD transcript exists for Teams turns -- console logging here
      // is the only visibility. An intentional gap, not a bug.
      console.error('Teams message handling failed:', error)
      if (isBrokenHistoryError(error)) {
        registry.reset(context.activity.conversation.id)
        console.warn(`Teams conversation reset after broken history: ${context.activity.conversation.id}`)
        await context.sendActivity(
          "Sorry, my memory of this chat got scrambled, so I've started it fresh. " +
            'Please send your request again in one message.'
        )
        return
      }
      await context.sendActivity('Sorry, something went wrong handling that.')
    }
  }

  // Queued per conversation: a message that arrives while Jack is still
  // answering the previous one in the same chat waits its turn.
  function respondInOrder(context: TurnContext, text: string): Promise<void> {
    return runInOrder(context.activity.conversation.id, () => respondTo(context, text))
  }

  handler.onMessage(async (context, next) => {
    const activity = context.activity
    const conversationType = activity.conversation?.conversationType

    if (conversationType === 'groupChat') {
      // Stricter than "any mention present" -- a group chat message might
      // mention a different participant while the bot is also a member.
      // Anything that doesn't match: ignore silently, no side effects.
      const mentions = TurnContext.getMentions(activity)
      const botWasMentioned = mentions.some((mention) => mention.mentioned.id === activity.recipient.id)
      if (botWasMentioned) {
        TurnContext.removeRecipientMention(activity) // mutates activity.text, stripping the mention span
        await respondInOrder(context, activity.text ?? '')
      }
    } else if (conversationType === 'personal') {
      // No mention to strip -- a 1:1 DM to Jack is already unambiguous, and
      // Teams doesn't tag the bot as a mention in a personal conversation
      // the way it does in a group chat.
      await respondInOrder(context, activity.text ?? '')
    }

    await next()
  })

  handler.onMembersAdded(async (context, next) => {
    const botAdded = (context.activity.membersAdded || []).some((m) => m.id === context.activity.recipient?.id)
    if (botAdded) {
      proactive?.store.record(context, null)
      console.log(`Teams: added to ${context.activity.conversation?.conversationType} ${context.activity.conversation?.id}`)
    }
    await next()
  })

  return handler
}
