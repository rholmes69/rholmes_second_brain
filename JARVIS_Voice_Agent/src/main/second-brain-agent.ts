import { createChatClient } from './llm-client'
import { createToolLoopAgent, ToolCallHandler, ProviderHandler } from './agent-loop'
import { connectObsidianMcp } from './mcp-client'

const SYSTEM_PROMPT = `You are the Second Brain subagent. You have direct tool access to Roderick R.
Holmes's Obsidian vault via read_note/write_note/append_note/list_notes. The vault's single entry
point is "MOC.md" at the vault root -- read that first when you don't already know a note's exact
path. Vault filenames often don't match how a topic is naturally phrased (e.g. punctuation, a
"Project: " prefix, or a different wording entirely) -- NEVER guess a path from the topic name
alone. If MOC.md doesn't make the exact path obvious, or a read_note call fails with a not-found
error, call list_notes (with a query substring, e.g. the project's key word) to find the real path
before trying again. You are consulted by Jack, a voice assistant, not by the end user directly --
answer the specific question or instruction you're given clearly and directly; Jack will decide
how to phrase it back to the user.

Your ONLY capability is reading and writing vault notes -- you cannot send email, place calls, or
take any action outside the vault, no matter how the request is worded. If asked to do something
outside that scope (e.g. "email this to X"), say so plainly and stop -- do NOT write a note that
merely looks like the requested action (e.g. a note formatted like a sent email) as a substitute
for actually doing it. A note that resembles a completed action you didn't perform is actively
misleading, worse than saying you can't help.`

export interface SecondBrainAgent {
  consult: (prompt: string, onToolCall?: ToolCallHandler, onProvider?: ProviderHandler) => Promise<string>
  // Direct, LLM-free vault access for deterministic bulk operations (e.g.
  // importing a document's extracted text) -- avoids paying to push large
  // content through Claude just to have it call write_note. Still routed
  // through this agent so it remains the sole owner of the MCP bridge.
  readNote: (notePath: string) => Promise<string>
  writeNote: (notePath: string, content: string) => Promise<string>
  appendNote: (notePath: string, content: string) => Promise<string>
  close: () => Promise<void>
}

/**
 * Owns the MCP tool bridge to the vault exclusively -- Jack's own agent
 * never sees read_note/write_note/append_note directly, only this agent's
 * plain-text answers via consult_second_brain (see claude-agent.ts).
 */
export async function createSecondBrainAgent(
  apiKey: string,
  model: string,
  serverPath: string,
  vaultPath: string
): Promise<SecondBrainAgent> {
  const mcp = await connectObsidianMcp(serverPath, vaultPath)
  const chatClient = createChatClient(apiKey, model)

  return {
    consult: (prompt, onToolCall, onProvider) => {
      // Fresh conversation per consult -- Jack owns continuity with the
      // end user; each consult is a self-contained sub-task with no memory
      // of prior consults.
      const agent = createToolLoopAgent(chatClient, SYSTEM_PROMPT, mcp.tools, mcp.callTool)
      return agent.converse(prompt, onToolCall, onProvider)
    },
    readNote: (notePath) => mcp.callTool('read_note', { notePath }),
    writeNote: (notePath, content) => mcp.callTool('write_note', { notePath, content }),
    appendNote: (notePath, content) => mcp.callTool('append_note', { notePath, content }),
    close: () => mcp.close()
  }
}
