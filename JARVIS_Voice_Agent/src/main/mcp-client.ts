import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type Anthropic from '@anthropic-ai/sdk'

export interface McpBridge {
  tools: Anthropic.Tool[]
  callTool: (name: string, input: unknown) => Promise<string>
  close: () => Promise<void>
}

/** process.env, minus undefined entries -- StdioClientTransport's env wants Record<string, string>. */
function currentEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }
  return env
}

/**
 * Connects an already-spawned MCP client, lists its tools, and wraps them in
 * the same shape both connect* functions below return -- the only thing that
 * differs between an Obsidian and a ticketing MCP server is how the
 * subprocess itself gets started (Node script vs. Python script), not how
 * its tools get bridged into Claude tool-use.
 */
async function wireMcpBridge(transport: StdioClientTransport): Promise<McpBridge> {
  const client = new Client({ name: 'jarvis-voice-agent', version: '1.0.0' }, { capabilities: {} })
  await client.connect(transport)

  const { tools: mcpTools } = await client.listTools()
  const tools: Anthropic.Tool[] = mcpTools.map((tool) => ({
    name: tool.name,
    description: tool.description ?? '',
    input_schema: tool.inputSchema as Anthropic.Tool['input_schema']
  }))

  return {
    tools,
    callTool: async (name, input) => {
      const result = await client.callTool({ name, arguments: input as Record<string, unknown> })
      const content = result.content as Array<{ type: string; text?: string }>
      const text = content.find((block) => block.type === 'text')?.text ?? ''
      if (result.isError) throw new Error(text || `Tool call failed: ${name}`)
      return text
    },
    close: () => client.close()
  }
}

/**
 * Spawns obsidian-mcp-server as a stdio subprocess and exposes its tools
 * translated 1:1 into Claude tool-use definitions -- if the server's tools
 * change, this picks it up automatically via listTools() at connect time.
 */
export async function connectObsidianMcp(serverPath: string, vaultPath: string): Promise<McpBridge> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: {
      ...currentEnv(),
      // process.execPath is the Electron binary, not plain Node -- without this,
      // it tries to launch the script as a full Electron app instead of running
      // it as a Node script, and never speaks the MCP protocol back over stdio.
      ELECTRON_RUN_AS_NODE: '1',
      OBSIDIAN_VAULT_PATH: vaultPath
    }
  })
  return wireMcpBridge(transport)
}

/**
 * Spawns the IT Ticketing System's MCP server (server.py, a Python/FastMCP
 * stdio script -- see ticketing-mcp-server/ next to this app) as a
 * subprocess, same bridge pattern as connectObsidianMcp above but for a
 * Python interpreter instead of Node.
 *
 * apiBaseUrl is passed through as the plain API_BASE_URL name server.py
 * itself reads via os.getenv -- Jack's own .env uses TICKETING_API_BASE_URL
 * to avoid that generic name colliding with anything else, so the rename
 * happens here at the one point that matters.
 */
export async function connectTicketingMcp(
  pythonPath: string,
  serverPath: string,
  apiBaseUrl: string
): Promise<McpBridge> {
  const transport = new StdioClientTransport({
    command: pythonPath,
    args: [serverPath],
    env: {
      ...currentEnv(),
      API_BASE_URL: apiBaseUrl
    }
  })
  return wireMcpBridge(transport)
}
