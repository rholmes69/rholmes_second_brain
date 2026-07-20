import { createClaudeAgent, ClaudeAgent } from './claude-agent'
import { SecondBrainAgent } from './second-brain-agent'
import { MemoryAgent } from './memory-agent'
import { SchedulerAgent } from './scheduler-agent'

export interface TeamsConversationRegistry {
  getAgent: (conversationId: string) => ClaudeAgent
}

/**
 * Gives every distinct Teams group chat its own independent JARVIS
 * conversation history, while all of them -- and the separate voice-channel
 * agent in ipc-handlers.ts -- share the same singleton secondBrain/memory/
 * scheduler instances (in particular secondBrain's one long-lived MCP
 * subprocess connection, which should never be duplicated per conversation).
 *
 * No eviction/TTL in v1: a long-running process accumulates one ClaudeAgent
 * (and its in-memory history) per distinct group chat for the process's
 * lifetime. Acceptable for local dev-only hosting; would need an LRU/TTL
 * policy before any real deployment.
 */
export function createTeamsConversationRegistry(
  apiKey: string,
  model: string,
  secondBrain: SecondBrainAgent,
  memory: MemoryAgent,
  scheduler: SchedulerAgent
): TeamsConversationRegistry {
  const agents = new Map<string, ClaudeAgent>()

  return {
    getAgent(conversationId) {
      let agent = agents.get(conversationId)
      if (!agent) {
        agent = createClaudeAgent(apiKey, model, secondBrain, memory, scheduler)
        agents.set(conversationId, agent)
      }
      return agent
    }
  }
}
