import { promises as fs } from 'fs'
import path from 'path'
import { Activity, CloudAdapter, ConversationReference, TurnContext } from 'botbuilder'

/**
 * Manager mode, step 1 (added 2026-12-08): proactive messaging.
 *
 * Before this Jack could only reply. Now every incoming Teams message saves
 * its chat's conversation reference (chat id, service URL, Jack's bot id) and
 * the sender's Teams id, email and name, in data/teams-chats.json so they
 * survive restarts. With a saved reference, Jack can start a message himself
 * via adapter.continueConversationAsync.
 *
 * Jack can only reach people who have messaged him: a 1:1 chat with them is
 * preferred, else the most recent group chat they spoke in (with an @mention).
 * See docs/jack-manager-mode-design.md in the Ansible repo.
 */

export interface KnownPerson {
  email: string
  name: string
  teamsId: string
  lastSeen: string
}

export type ChatMode = 'assistant' | 'manager'

export interface ChatRecord {
  id: string
  type: string // 'personal' | 'groupChat'
  mode: ChatMode
  reference: Partial<ConversationReference>
  members: Record<string, KnownPerson> // keyed by email; people seen speaking in this chat
  updated: string
  modeChangedBy?: string
  modeChangedAt?: string
}

interface StoreFile {
  version: 1
  chats: Record<string, ChatRecord>
}

export interface Route {
  person: KnownPerson
  chat: ChatRecord
  viaGroup: boolean
}

export class TeamsChatStore {
  private data: StoreFile = { version: 1, chats: {} }
  private saveChain: Promise<void> = Promise.resolve()

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, 'utf8')) as StoreFile
      if (parsed && parsed.chats) this.data = parsed
      console.log(`Teams chat store: ${Object.keys(this.data.chats).length} chat(s) loaded from ${this.file}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error('Teams chat store: could not read file, starting empty:', error)
      }
    }
  }

  /** Saves this chat's reference and (if known) the sender. Cheap; writes only when something changed. */
  record(context: TurnContext, sender?: { email: string; name: string } | null): void {
    const activity = context.activity
    const chatId = activity.conversation?.id
    if (!chatId || !activity.serviceUrl) return

    const reference = TurnContext.getConversationReference(activity)
    // A stored activityId would turn every proactive message into a reply to that old message.
    delete reference.activityId
    delete reference.user

    const now = new Date().toISOString()
    let chat = this.data.chats[chatId]
    let changed = false
    if (!chat) {
      chat = {
        id: chatId,
        type: activity.conversation.conversationType || 'unknown',
        mode: 'assistant',
        reference,
        members: {},
        updated: now
      }
      this.data.chats[chatId] = chat
      changed = true
    } else if (chat.reference.serviceUrl !== reference.serviceUrl || chat.reference.bot?.id !== reference.bot?.id) {
      chat.reference = reference
      changed = true
    }

    const fromId = activity.from?.id
    if (sender && fromId && fromId !== activity.recipient?.id) {
      const existing = chat.members[sender.email]
      if (!existing || existing.teamsId !== fromId || existing.name !== sender.name) changed = true
      chat.members[sender.email] = { email: sender.email, name: sender.name, teamsId: fromId, lastSeen: now }
    }
    chat.updated = now
    if (changed) this.save()
  }

  /** Everyone Jack can reach, newest first, one entry per email. */
  people(): KnownPerson[] {
    const byEmail = new Map<string, KnownPerson>()
    for (const chat of Object.values(this.data.chats)) {
      for (const p of Object.values(chat.members)) {
        const seen = byEmail.get(p.email)
        if (!seen || seen.lastSeen < p.lastSeen) byEmail.set(p.email, p)
      }
    }
    return [...byEmail.values()].sort((a, b) => b.lastSeen.localeCompare(a.lastSeen))
  }

  /** Matches an email, a full name, or the start of any name word ("Jamari", "griffin"). */
  find(query: string): KnownPerson[] {
    const q = query.trim().toLowerCase().replace(/^@/, '')
    if (!q) return []
    const people = this.people()
    const exact = people.filter((p) => p.email === q || p.email.split('@')[0] === q || p.name.toLowerCase() === q)
    if (exact.length) return exact
    return people.filter((p) => p.name.toLowerCase().split(/[\s,.]+/).some((word) => word.startsWith(q)))
  }

  /** Prefers the person's 1:1 chat with Jack; else the most recent group chat they spoke in. */
  routeTo(email: string): Route | null {
    let group: Route | null = null
    for (const chat of Object.values(this.data.chats)) {
      const person = chat.members[email]
      if (!person) continue
      if (chat.type === 'personal') return { person, chat, viaGroup: false }
      if (!group || group.person.lastSeen < person.lastSeen) group = { person, chat, viaGroup: true }
    }
    return group
  }

  getMode(chatId: string): ChatMode {
    return this.data.chats[chatId]?.mode ?? 'assistant'
  }

  /** Step 2: per-chat mode, saved with the chat. Returns false if the chat isn't saved yet. */
  setMode(chatId: string, mode: ChatMode, by: string): boolean {
    const chat = this.data.chats[chatId]
    if (!chat) return false
    chat.mode = mode
    chat.modeChangedBy = by
    chat.modeChangedAt = new Date().toISOString()
    this.save()
    return true
  }

  /** Serialized, atomic (temp file + rename), owner-only file mode. */
  private save(): void {
    const snapshot = JSON.stringify(this.data, null, 2)
    this.saveChain = this.saveChain
      .then(async () => {
        await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
        const tmp = `${this.file}.tmp`
        await fs.writeFile(tmp, snapshot, { mode: 0o600 })
        await fs.rename(tmp, this.file)
      })
      .catch((error) => console.error('Teams chat store: save failed:', error))
  }
}

/** Sends a message into a saved chat. In a group chat the person is @mentioned. Returns the message id. */
export async function sendProactive(
  adapter: CloudAdapter,
  appId: string,
  route: Route,
  text: string
): Promise<string | undefined> {
  let messageId: string | undefined
  await adapter.continueConversationAsync(appId, route.chat.reference as ConversationReference, async (context) => {
    const activity: Partial<Activity> = { type: 'message', text }
    if (route.viaGroup) {
      const tag = `<at>${route.person.name}</at>`
      activity.text = `${tag} ${text}`
      activity.entities = [{ type: 'mention', mentioned: { id: route.person.teamsId, name: route.person.name }, text: tag }]
    }
    const response = await context.sendActivity(activity)
    messageId = response?.id
  })
  return messageId
}
