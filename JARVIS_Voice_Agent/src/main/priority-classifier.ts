import Anthropic from '@anthropic-ai/sdk'
import { createChatClient, ChatClient } from './llm-client'

const SYSTEM_PROMPT = `You are an IT ticket priority classifier for Delta Health Center. Given a
ticket's title and description, assign exactly one priority level by calling set_priority. Use
these definitions:

- P1 (Critical): A complete system outage, multiple users blocked, or anything directly impacting
  patient care -- e.g. EHR/NextGen down, a clinic site fully offline, a security incident.
- P2 (High): A single user or small group blocked from essential work, with no workaround
  available.
- P3 (Normal): A standard issue with a workaround available, or something affecting one user's
  convenience without fully blocking their work.
- P4 (Low): Minor, cosmetic, or non-urgent -- e.g. a feature request, a small inconvenience with no
  real deadline.

Always call set_priority exactly once with your best judgment based on the title and description
given. Never ask a clarifying question and never respond with plain text -- if the ticket is
ambiguous or under-described, default to P3 rather than guessing wildly at the extremes.`

const SET_PRIORITY_TOOL: Anthropic.Tool = {
  name: 'set_priority',
  description: 'Record the assigned priority for this ticket. Call this exactly once.',
  input_schema: {
    type: 'object',
    properties: {
      priority: {
        type: 'string',
        enum: ['P1', 'P2', 'P3', 'P4'],
        description: 'The assigned priority level'
      }
    },
    required: ['priority']
  }
}

const VALID_PRIORITIES = new Set(['P1', 'P2', 'P3', 'P4'])

// Exported so the caller (web-server.ts) can use the exact same fallback
// value if it also wants to time out the call independently of classify()'s
// own retry -- keeping "what does 'couldn't classify' resolve to" defined
// in exactly one place.
export const DEFAULT_PRIORITY = 'P3'

export interface PriorityClassifier {
  classify: (title: string, description: string) => Promise<string>
}

async function attempt(chatClient: ChatClient, title: string, description: string): Promise<string | null> {
  const response = await chatClient.create({
    system: SYSTEM_PROMPT,
    tools: [SET_PRIORITY_TOOL],
    messages: [{ role: 'user', content: `Ticket title: ${title}\n\nTicket description: ${description}` }]
  })
  const toolUse = response.content.find(
    (block): block is Anthropic.ToolUseBlock => block.type === 'tool_use' && block.name === 'set_priority'
  )
  const priority = (toolUse?.input as { priority?: string } | undefined)?.priority
  return priority && VALID_PRIORITIES.has(priority) ? priority : null
}

/**
 * One-shot IT-ticket priority classifier for the ticketing backend's
 * create-ticket flow -- deliberately NOT routed through consult_ticketing or
 * the conversational agent loop (see web-server.ts's
 * /api/classify-ticket-priority route): that flow needs one fast,
 * guaranteed-valid P1-P4 answer for a machine caller, not a multi-tool
 * conversation with a human. Reuses the same ChatClient the rest of Jack
 * uses (Claude, falling back to the same local Ollama/qwen2.5 instance the
 * ticketing backend was calling directly before this existed) -- so
 * classification quality only ever gets better than the direct-Qwen2.5
 * baseline it's replacing, never worse.
 */
export function createPriorityClassifier(apiKey: string, model: string): PriorityClassifier {
  const chatClient = createChatClient(apiKey, model)

  return {
    async classify(title, description) {
      // One retry before giving up -- the local Ollama fallback occasionally
      // skips the tool call entirely and answers with plain text instead
      // (verified live elsewhere in this app, see llm-client.ts). A ticket's
      // priority must never be left unset because of that -- a safe default
      // always wins over surfacing an error to the ticketing backend.
      const first = await attempt(chatClient, title, description).catch(() => null)
      if (first) return first
      const second = await attempt(chatClient, title, description).catch(() => null)
      return second ?? DEFAULT_PRIORITY
    }
  }
}
