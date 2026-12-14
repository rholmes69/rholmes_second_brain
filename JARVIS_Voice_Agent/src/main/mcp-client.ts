import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type Anthropic from '@anthropic-ai/sdk'
import type { TicketingConfig } from './config'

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

async function connectClient(makeTransport: () => Transport): Promise<Client> {
  const client = new Client({ name: 'jarvis-voice-agent', version: '1.0.0' }, { capabilities: {} })
  await client.connect(makeTransport())
  return client
}

/**
 * True only for failures where the request provably never ran on the
 * server, so retrying can't double-apply a non-idempotent tool like
 * create_ticket: the remote server forgot our session (404 -- it restarted,
 * e.g. a UAT deploy) or refused the TCP connection outright. Anything else
 * (timeouts, 5xx mid-call) is surfaced as-is rather than retried.
 */
function isSafeToReconnect(error: unknown): boolean {
  if (error instanceof StreamableHTTPError && error.code === 404) return true
  const cause = (error as { cause?: { code?: string } } | undefined)?.cause
  return cause?.code === 'ECONNREFUSED'
}

/**
 * Connects an MCP client, lists its tools, and wraps them in the same shape
 * both connect* functions below return -- the only thing that differs
 * between an Obsidian and a ticketing MCP server is the transport (local
 * stdio subprocess vs. remote streamable HTTP), not how its tools get
 * bridged into Claude tool-use.
 *
 * reconnect: for remote servers, which can restart underneath a long-lived
 * Jack process. A stdio subprocess lives and dies with Jack, so it never
 * needs this.
 */
async function wireMcpBridge(makeTransport: () => Transport, reconnect = false): Promise<McpBridge> {
  let client: Client | undefined = await connectClient(makeTransport)

  const { tools: mcpTools } = await client.listTools()
  const tools: Anthropic.Tool[] = mcpTools.map((tool) => ({
    name: tool.name,
    description: tool.description ?? '',
    input_schema: tool.inputSchema as Anthropic.Tool['input_schema']
  }))

  return {
    tools,
    callTool: async (name, input) => {
      const request = { name, arguments: input as Record<string, unknown> }
      let result
      try {
        client ??= await connectClient(makeTransport)
        result = await client.callTool(request)
      } catch (error) {
        if (!reconnect || !isSafeToReconnect(error)) throw error
        console.log(`MCP call ${name} failed (${error instanceof Error ? error.message : String(error)}); reconnecting and retrying once.`)
        await client?.close().catch(() => undefined)
        // Left undefined if the reconnect itself fails, so the next call tries again.
        client = undefined
        client = await connectClient(makeTransport)
        result = await client.callTool(request)
      }
      const content = result.content as Array<{ type: string; text?: string }>
      const text = content.find((block) => block.type === 'text')?.text ?? ''
      if (result.isError) throw new Error(text || `Tool call failed: ${name}`)
      return text
    },
    close: async () => {
      await client?.close()
    }
  }
}

/**
 * Spawns obsidian-mcp-server as a stdio subprocess and exposes its tools
 * translated 1:1 into Claude tool-use definitions -- if the server's tools
 * change, this picks it up automatically via listTools() at connect time.
 */
export async function connectObsidianMcp(serverPath: string, vaultPath: string): Promise<McpBridge> {
  return wireMcpBridge(
    () =>
      new StdioClientTransport({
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
  )
}

/**
 * Connects to the IT Ticketing System's MCP server (server.py, Python/FastMCP)
 * in one of two ways, chosen by loadTicketingConfig:
 *
 * - http (since 2026-11-04): the server runs as its own container on VM 103
 *   (it-ticketing-uat) behind Caddy at TICKETING_MCP_URL, streamable HTTP,
 *   bearer-key auth. Entra credentials live on that server, not here. The
 *   hostname is pinned in /etc/hosts and Caddy's internal CA is trusted via
 *   NODE_EXTRA_CA_CERTS in the jarvis-web systemd unit.
 * - stdio (legacy fallback): spawns server.py locally as a subprocess.
 *   apiBaseUrl is passed through as the plain API_BASE_URL name server.py
 *   itself reads via os.getenv -- Jack's own .env uses TICKETING_API_BASE_URL
 *   to avoid that generic name colliding with anything else.
 */
export async function connectTicketingMcp(config: TicketingConfig): Promise<McpBridge> {
  if (config.mode === 'http') {
    const url = new URL(config.TICKETING_MCP_URL)
    const headers = { Authorization: `Bearer ${config.TICKETING_MCP_API_KEY}` }
    return wireMcpBridge(() => new StreamableHTTPClientTransport(url, { requestInit: { headers } }), true)
  }
  return wireMcpBridge(
    () =>
      new StdioClientTransport({
        command: config.TICKETING_PYTHON_PATH,
        args: [config.TICKETING_MCP_SERVER_PATH],
        env: {
          ...currentEnv(),
          API_BASE_URL: config.TICKETING_API_BASE_URL
        }
      })
  )
}
