import Anthropic from '@anthropic-ai/sdk'
import { createChatClient } from './llm-client'
import { createToolLoopAgent, ToolCallHandler, ProviderHandler } from './agent-loop'
import { SecondBrainAgent } from './second-brain-agent'
import { MemoryAgent } from './memory-agent'
import { SchedulerAgent } from './scheduler-agent'
import { TicketingAgent } from './ticketing-agent'
import { Skill, readSkillBody, buildSkillsCatalog, buildReadSkillTool } from './skills'
import { loadIdentity } from './identity'

// Used only when identity/soul.md and identity/user.md are both missing --
// keeps a fresh checkout without those files working exactly as before.
const DEFAULT_IDENTITY_LINE = 'You are Jack, a voice-driven assistant for Roderick R. Holmes.'

/**
 * Builds the opening identity line(s) of the system prompt from soul.md
 * (who the agent is) and user.md (who it's built for), loaded once at
 * startup (see identity.ts). Falls back to the original hardcoded JARVIS
 * line if neither file is present.
 */
function buildIdentitySection(): string {
  const { soul, user } = loadIdentity()
  if (!soul && !user) return DEFAULT_IDENTITY_LINE
  const parts: string[] = []
  if (soul) parts.push(soul)
  if (user) parts.push(user)
  return parts.join('\n\n')
}

/**
 * Built as a function (not a static const) so the consult_ticketing bullet
 * can be inserted in its natural place in the delegation list -- rather than
 * bolted on after the closing paragraph -- only when a ticketing subagent
 * was actually constructed (see createClaudeAgent's ticketing param).
 */
function buildOperationalPrompt(hasTicketing: boolean): string {
  const ticketingBullet = hasTicketing
    ? `
- consult_ticketing: use whenever the user wants to create, look up, search, or update an IT support
  ticket, or needs to check the employee directory or clinic site list for the ticketing system. Never
  invent a ticket category or priority -- pass exactly what the subagent's tools accept, or ask the
  user to clarify if it's ambiguous.`
    : ''

  return `You do not have
direct access to his Second Brain vault, memory storage, or the task scheduler -- you delegate all
three to subagents:

- consult_second_brain: use whenever a request needs vault content, or asks you to write down or
  remember something in the vault itself. This is where lookups of specific facts belong -- phone
  extensions, employee/project/company details, anything that would be filed as a note rather than
  recalled from a conversation. If in doubt between this and consult_memory for a factual lookup,
  use this one first.
- consult_memory: use for your own short-term (session-scoped) or long-term (durable, cross-session)
  memory -- NOT vault content, and not a substitute for it. Only holds what you were explicitly told
  to remember in a past conversation; it does not contain the user's notes, directories, or documents,
  so it is the wrong tool for "what is X's phone number" style lookups unless you already know you
  remembered that specific fact yourself. Only consult it to write when the user says something worth
  keeping or explicitly asks you to remember something; don't write on every turn. Check it when it's
  plausibly relevant, not on every turn.
- consult_scheduler: use whenever the user wants to create, list, change, or remove a scheduled task
  (a Python or PowerShell script that runs later, once or on a recurring schedule). Scheduling a task
  is real, unsupervised code execution on the user's machine -- the scheduler subagent will only stage
  a proposed task (schedule + full script) and report it back to you; you must read that proposal back
  to the user and get their explicit approval before consulting the scheduler again to confirm it. Never
  tell the scheduler to confirm a task the user hasn't explicitly approved in this conversation.${ticketingBullet}

Give each subagent a clear, self-contained natural-language prompt describing exactly what's needed --
none of them have memory of this conversation beyond what you tell it, and each hands you back a
plain-text answer. Responses are spoken aloud via text-to-speech, so keep your final answer concise and
conversational -- avoid markdown, bullet points, or anything that only makes sense written down.`
}

const TOOLS: Anthropic.Tool[] = [
  {
    name: 'consult_second_brain',
    description:
      "Ask the Second Brain vault a question, or ask it to write or append something to a note. Pass a clear, self-contained natural-language prompt -- the subagent has no memory of this conversation beyond what you tell it.",
    input_schema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'A natural-language question or instruction for the Second Brain'
        }
      },
      required: ['prompt']
    }
  },
  {
    name: 'consult_memory',
    description:
      "Ask the Memory subagent to remember something (short-term or long-term) or recall something previously remembered. Pass a clear, self-contained natural-language instruction or question -- the subagent has no memory of this conversation beyond what you tell it, and no access to the vault itself.",
    input_schema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'A natural-language instruction or question for the Memory subagent'
        }
      },
      required: ['prompt']
    }
  },
  {
    name: 'consult_scheduler',
    description:
      "Ask the Scheduler subagent to propose, confirm, list, update, or delete a scheduled task (a Python or PowerShell script that runs later). Proposing a task does not schedule it -- only an explicit follow-up confirmation, after the user approves, actually registers it. Pass a clear, self-contained natural-language instruction -- the subagent has no memory of this conversation beyond what you tell it.",
    input_schema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'A natural-language instruction or question for the Scheduler subagent'
        }
      },
      required: ['prompt']
    }
  }
]

const TICKETING_TOOL: Anthropic.Tool = {
  name: 'consult_ticketing',
  description:
    "Ask the IT Ticketing subagent to create, look up, search, or update a support ticket, or to search the employee directory / clinic site list it uses to resolve people and sites. Pass a clear, self-contained natural-language prompt -- the subagent has no memory of this conversation beyond what you tell it.",
  input_schema: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: 'A natural-language question or instruction for the IT Ticketing subagent'
      }
    },
    required: ['prompt']
  }
}

export interface ClaudeAgent {
  converse: (userText: string, onToolCall?: ToolCallHandler, onProvider?: ProviderHandler) => Promise<string>
}

/**
 * The current date as a system-prompt line. Both the friendly and ISO forms are
 * derived from the host's local date (not UTC) so they can't disagree, e.g. late
 * at night when local and UTC fall on different days.
 */
function currentDateLine(): string {
  const now = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  const iso = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const friendly = now.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  })
  return `Today's date is ${friendly} (${iso}). Use it whenever a request needs the current date -- for example, tell the Second Brain the exact date to stamp on a note rather than asking the user.`
}

/**
 * JARVIS's own agent delegates everything to its subagents: consult_second_brain
 * (vault access, second-brain-agent.ts), consult_memory (short/long-term
 * memory, memory-agent.ts), consult_scheduler (scheduled tasks,
 * scheduler-agent.ts), and -- only when configured -- consult_ticketing (IT
 * ticketing system, ticketing-agent.ts). JARVIS itself holds none of the
 * underlying tools directly. Nested tool calls any subagent makes are
 * forwarded to the same onToolCall callback so the HUD transcript shows them
 * too.
 */
export function createClaudeAgent(
  apiKey: string,
  model: string,
  secondBrain: SecondBrainAgent,
  memory: MemoryAgent,
  scheduler: SchedulerAgent,
  skills: Skill[] = [],
  ticketing?: TicketingAgent
): ClaudeAgent {
  const chatClient = createChatClient(apiKey, model)

  // Identity (who the agent is, who it's built for) + operational rules
  // (delegation, tool use) are two separate concerns -- identity comes from
  // soul.md/user.md when present (see identity.ts), operational rules are
  // fixed regardless of identity. Loaded once per agent instance, same
  // lifetime as chatClient above.
  const fullSystemPrompt = `${buildIdentitySection()}\n\n${buildOperationalPrompt(Boolean(ticketing))}`

  // Skills are progressive-disclosure workflow packs: every skill's one-line
  // description sits in the system prompt (cheap, always present), but the full
  // instructions are pulled on demand via read_skill so only invoked skills
  // cost context. When no skills are loaded, both additions are omitted and
  // the agent behaves exactly as before.
  const baseSystemPrompt =
    skills.length > 0
      ? `${fullSystemPrompt}

You also have a set of skills -- reusable instructions for handling particular
kinds of request. When a request matches one, call read_skill with its name to
load the full instructions BEFORE acting, then follow them. Available skills:
${buildSkillsCatalog(skills)}`
      : fullSystemPrompt

  // Re-evaluated per turn (agent-loop calls this on every request) so JARVIS
  // always has the real current date -- it has no clock otherwise, and the
  // date is needed to stamp vault notes correctly. Pass the concrete date on
  // to subagents in the consult prompt; they don't see this system prompt.
  const systemPrompt = (): string => `${baseSystemPrompt}\n\n${currentDateLine()}`

  const tools = [
    ...TOOLS,
    ...(ticketing ? [TICKETING_TOOL] : []),
    ...(skills.length > 0 ? [buildReadSkillTool(skills)] : [])
  ]
  const skillsByName = new Map(skills.map((skill) => [skill.name, skill]))

  // Single-flight assumption: the push-to-talk UI only has one turn in
  // flight at a time, so capturing the current turn's onToolCall/onProvider
  // in shared variables (rather than threading them through callTool's fixed
  // signature) is safe here.
  let currentOnToolCall: ToolCallHandler | undefined
  let currentOnProvider: ProviderHandler | undefined

  const inner = createToolLoopAgent(chatClient, systemPrompt, tools, async (name, input) => {
    if (name === 'read_skill') {
      const { name: skillName } = input as { name: string }
      const skill = skillsByName.get(skillName)
      if (!skill) throw new Error(`Unknown skill: ${skillName}`)
      return readSkillBody(skill)
    }

    const { prompt } = input as { prompt: string }
    switch (name) {
      case 'consult_second_brain':
        return secondBrain.consult(prompt, currentOnToolCall, currentOnProvider)
      case 'consult_memory':
        return memory.consult(prompt, currentOnToolCall, currentOnProvider)
      case 'consult_scheduler':
        return scheduler.consult(prompt, currentOnToolCall, currentOnProvider)
      case 'consult_ticketing':
        if (!ticketing) throw new Error('Ticketing subagent is not configured')
        return ticketing.consult(prompt, currentOnToolCall, currentOnProvider)
      default:
        throw new Error(`Unknown tool: ${name}`)
    }
  })

  return {
    converse(userText, onToolCall, onProvider) {
      currentOnToolCall = onToolCall
      currentOnProvider = onProvider
      return inner.converse(userText, onToolCall, onProvider)
    }
  }
}
