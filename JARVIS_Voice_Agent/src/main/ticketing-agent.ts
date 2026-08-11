import { createChatClient } from './llm-client'
import { createToolLoopAgent, ToolCallHandler, ProviderHandler } from './agent-loop'
import { connectTicketingMcp } from './mcp-client'

const SYSTEM_PROMPT = `You are the IT Ticketing subagent for Delta Health Center. You have direct tool
access to the ticketing system: create_ticket, get_ticket, search_tickets, update_ticket,
lookup_employee, and list_clinic_sites. Ticket categories are exactly: 'Hardware/Workstation',
'Software', 'EHR/NextGen', 'Network/Connectivity', 'Telecom' -- never invent other values. Priorities
are 'P1' through 'P4'; statuses are 'open', 'in_progress', 'resolved'. Whenever a ticket needs to
reference a specific employee (as the requester's real subject, the affected employee, or the
assigned technician), resolve their exact email with lookup_employee first rather than guessing --
ticket fields link by email/id, not by name alone, so an unresolved name will fail or silently
attach to the wrong person. You are consulted by Jack, a voice assistant, not by the end user
directly -- answer the specific question or instruction you're given clearly and directly; Jack will
decide how to phrase it back to the user.`

export interface TicketingAgent {
  consult: (prompt: string, onToolCall?: ToolCallHandler, onProvider?: ProviderHandler) => Promise<string>
  close: () => Promise<void>
}

/**
 * Owns the MCP bridge to the IT ticketing system exclusively -- Jack's own
 * agent never sees create_ticket/search_tickets/update_ticket/etc. directly,
 * only this agent's plain-text answers via consult_ticketing (see
 * claude-agent.ts). Mirrors second-brain-agent.ts's shape.
 */
export async function createTicketingAgent(
  apiKey: string,
  model: string,
  pythonPath: string,
  serverPath: string,
  apiBaseUrl: string
): Promise<TicketingAgent> {
  const mcp = await connectTicketingMcp(pythonPath, serverPath, apiBaseUrl)
  const chatClient = createChatClient(apiKey, model)

  return {
    consult: (prompt, onToolCall, onProvider) => {
      // Fresh conversation per consult, same reasoning as second-brain-agent.ts:
      // Jack owns continuity with the end user, each consult is self-contained.
      const agent = createToolLoopAgent(chatClient, SYSTEM_PROMPT, mcp.tools, mcp.callTool)
      return agent.converse(prompt, onToolCall, onProvider)
    },
    close: () => mcp.close()
  }
}
