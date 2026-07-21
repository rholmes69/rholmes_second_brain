import Anthropic from '@anthropic-ai/sdk'
import { createToolLoopAgent, ToolCallHandler } from './agent-loop'
import { connectObsidianMcp } from './mcp-client'

const SYSTEM_PROMPT = `You are the Second Brain subagent. You have direct tool access to Roderick R.
Holmes's Obsidian vault via read_note/write_note/append_note. The vault's single entry point is
"MOC.md" at the vault root -- read that first when you don't already know a note's exact path,
rather than guessing folder/file names. You are consulted by JARVIS, a voice assistant, not by the
end user directly -- answer the specific question or instruction you're given clearly and directly;
JARVIS will decide how to phrase it back to the user.`

export interface SecondBrainAgent {
  consult: (prompt: string, onToolCall?: ToolCallHandler) => Promise<string>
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
 * Owns the MCP tool bridge to the vault exclusively -- JARVIS's own agent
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
  const client = new Anthropic({ apiKey })

  return {
    consult: (prompt, onToolCall) => {
      // Fresh conversation per consult -- JARVIS owns continuity with the
      // end user; each consult is a self-contained sub-task with no memory
      // of prior consults.
      const agent = createToolLoopAgent(client, model, SYSTEM_PROMPT, mcp.tools, mcp.callTool)
      return agent.converse(prompt, onToolCall)
    },
    readNote: (notePath) => mcp.callTool('read_note', { notePath }),
    writeNote: (notePath, content) => mcp.callTool('write_note', { notePath, content }),
    appendNote: (notePath, content) => mcp.callTool('append_note', { notePath, content }),
    close: () => mcp.close()
  }
}
