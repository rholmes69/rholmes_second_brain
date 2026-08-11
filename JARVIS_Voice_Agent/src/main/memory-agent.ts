import Anthropic from '@anthropic-ai/sdk'
import { createChatClient } from './llm-client'
import { createToolLoopAgent, ToolCallHandler, ProviderHandler } from './agent-loop'
import { rememberShortTerm, recallShortTerm, rememberLongTerm, recallLongTerm } from './memory'

const SYSTEM_PROMPT = `You are the Memory subagent. You manage Jack's own memory, separate from the
Second Brain vault:
- Short-term memory (remember_short_term / recall_short_term) is session-scoped context -- things
  worth tracking for this conversation or the near future, not permanent facts. Backed by memory.md.
- Long-term memory (remember_long_term / recall_long_term) is durable facts that should persist
  indefinitely across sessions -- preferences, standing facts, decisions. Backed by a SQLite database.
You are consulted by Jack, not the end user directly -- carry out the specific memory instruction or
query you're given (remember this, recall that) and report back plainly what you did or found. Pick
the tool that matches the request; if it's ambiguous whether something is short- or long-term, prefer
short-term unless Jack's prompt signals it should persist indefinitely.`

const TOOLS: Anthropic.Tool[] = [
  {
    name: 'remember_short_term',
    description:
      'Save a short-term memory note (session-scoped context, recent facts, in-progress details) to memory.md. Use for things worth tracking during this conversation or the near future, not permanent facts.',
    input_schema: {
      type: 'object',
      properties: {
        note: { type: 'string', description: 'The note to remember' }
      },
      required: ['note']
    }
  },
  {
    name: 'recall_short_term',
    description: 'Read back everything currently stored in short-term memory (memory.md).',
    input_schema: { type: 'object', properties: {} }
  },
  {
    name: 'remember_long_term',
    description:
      'Save a durable, long-term fact to the persistent memory database. Use for things that should be remembered indefinitely across sessions (preferences, standing facts, decisions), not transient session details.',
    input_schema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'The fact to remember' },
        tags: { type: 'string', description: 'Optional comma-separated tags to help find this later' }
      },
      required: ['content']
    }
  },
  {
    name: 'recall_long_term',
    description: 'Search long-term memory for facts matching a query (matches against content and tags).',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword or phrase to search for' }
      },
      required: ['query']
    }
  }
]

export interface MemoryAgent {
  consult: (prompt: string, onToolCall?: ToolCallHandler, onProvider?: ProviderHandler) => Promise<string>
  // Direct, LLM-free short-term memory access for deterministic fast paths
  // (e.g. the phone-lookup cache in web-server.ts) -- avoids paying to push
  // a trivial cache read/write through an LLM tool-call loop just to have it
  // call remember_short_term/recall_short_term. Same rationale as
  // SecondBrainAgent's readNote/writeNote/appendNote passthroughs.
  rememberShort: (note: string, ttlMinutes?: number) => Promise<string>
  recallShort: () => Promise<string>
}

/**
 * Owns both short-term (memory.md) and long-term (SQLite) memory exclusively
 * -- Jack's own agent never calls the remember/recall tools directly, only
 * consult_memory (see claude-agent.ts).
 */
export function createMemoryAgent(apiKey: string, model: string): MemoryAgent {
  const chatClient = createChatClient(apiKey, model)

  return {
    rememberShort: (note, ttlMinutes) => rememberShortTerm(note, ttlMinutes),
    recallShort: () => recallShortTerm(),
    consult: (prompt, onToolCall, onProvider) => {
      // Fresh conversation per consult -- Jack owns continuity with the
      // end user; each consult is a self-contained sub-task with no memory
      // of prior consults (the memory *content* persists on disk regardless,
      // just not this agent's own conversation history).
      const agent = createToolLoopAgent(chatClient, SYSTEM_PROMPT, TOOLS, async (name, input) => {
        switch (name) {
          case 'remember_short_term': {
            const { note } = input as { note: string }
            return rememberShortTerm(note)
          }
          case 'recall_short_term':
            return recallShortTerm()
          case 'remember_long_term': {
            const { content, tags } = input as { content: string; tags?: string }
            return rememberLongTerm(content, tags)
          }
          case 'recall_long_term': {
            const { query } = input as { query: string }
            return recallLongTerm(query)
          }
          default:
            throw new Error(`Unknown tool: ${name}`)
        }
      })
      return agent.converse(prompt, onToolCall, onProvider)
    }
  }
}
