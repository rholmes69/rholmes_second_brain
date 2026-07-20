import Anthropic from '@anthropic-ai/sdk'
import { createToolLoopAgent, ToolCallHandler } from './agent-loop'
import { SecondBrainAgent } from './second-brain-agent'
import { MemoryAgent } from './memory-agent'
import { SchedulerAgent } from './scheduler-agent'

const SYSTEM_PROMPT = `You are JARVIS, a voice-driven assistant for Roderick R. Holmes. You do not have
direct access to his Second Brain vault, memory storage, or the task scheduler -- you delegate all
three to subagents:

- consult_second_brain: use whenever a request needs vault content, or asks you to write down or
  remember something in the vault itself.
- consult_memory: use for your own short-term (session-scoped) or long-term (durable, cross-session)
  memory -- not vault content. Only consult it to write when the user says something worth keeping or
  explicitly asks you to remember something; don't write on every turn. Check it when it's plausibly
  relevant, not on every turn.
- consult_scheduler: use whenever the user wants to create, list, change, or remove a scheduled task
  (a Python or PowerShell script that runs later, once or on a recurring schedule). Scheduling a task
  is real, unsupervised code execution on the user's machine -- the scheduler subagent will only stage
  a proposed task (schedule + full script) and report it back to you; you must read that proposal back
  to the user and get their explicit approval before consulting the scheduler again to confirm it. Never
  tell the scheduler to confirm a task the user hasn't explicitly approved in this conversation.

Give each subagent a clear, self-contained natural-language prompt describing exactly what's needed --
none of them have memory of this conversation beyond what you tell it, and each hands you back a
plain-text answer. Responses are spoken aloud via text-to-speech, so keep your final answer concise and
conversational -- avoid markdown, bullet points, or anything that only makes sense written down.`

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

export interface ClaudeAgent {
  converse: (userText: string, onToolCall?: ToolCallHandler) => Promise<string>
}

/**
 * JARVIS's own agent delegates everything to three subagents: consult_second_brain
 * (vault access, second-brain-agent.ts), consult_memory (short/long-term
 * memory, memory-agent.ts), and consult_scheduler (scheduled tasks,
 * scheduler-agent.ts). JARVIS itself holds none of the underlying tools
 * directly. Nested tool calls any subagent makes are forwarded to the same
 * onToolCall callback so the HUD transcript shows them too.
 */
export function createClaudeAgent(
  apiKey: string,
  model: string,
  secondBrain: SecondBrainAgent,
  memory: MemoryAgent,
  scheduler: SchedulerAgent
): ClaudeAgent {
  const client = new Anthropic({ apiKey })

  // Single-flight assumption: the push-to-talk UI only has one turn in
  // flight at a time, so capturing the current turn's onToolCall in a
  // shared variable (rather than threading it through callTool's fixed
  // signature) is safe here.
  let currentOnToolCall: ToolCallHandler | undefined

  const inner = createToolLoopAgent(client, model, SYSTEM_PROMPT, TOOLS, async (name, input) => {
    const { prompt } = input as { prompt: string }
    switch (name) {
      case 'consult_second_brain':
        return secondBrain.consult(prompt, currentOnToolCall)
      case 'consult_memory':
        return memory.consult(prompt, currentOnToolCall)
      case 'consult_scheduler':
        return scheduler.consult(prompt, currentOnToolCall)
      default:
        throw new Error(`Unknown tool: ${name}`)
    }
  })

  return {
    converse(userText, onToolCall) {
      currentOnToolCall = onToolCall
      return inner.converse(userText, onToolCall)
    }
  }
}
