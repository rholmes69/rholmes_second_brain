import { config } from 'dotenv'
config()
import express from 'express'
import { resolve } from 'path'
import { createSecondBrainAgent } from './src/main/second-brain-agent'
import { createMemoryAgent } from './src/main/memory-agent'
import { createSchedulerAgent } from './src/main/scheduler-agent'
import { createTeamsAdapter } from './src/main/teams-adapter'
import { createTeamsConversationRegistry } from './src/main/teams-conversations'
import { createTeamsHandler } from './src/main/teams-handler'

const MOCK_CHANNEL_PORT = 39871
const BOT_PORT = 39872
const BOT_ID = 'bot-id-123'

// Mock "channel" server -- stands in for what the real Bot Framework Emulator
// (or Azure) does: receives the outbound reply activity the bot sends via
// context.sendActivity(), which CloudAdapter delivers as a POST back to the
// activity's serviceUrl.
const receivedActivities: unknown[] = []
const mockApp = express()
mockApp.use(express.json())
mockApp.post('/v3/conversations/:conversationId/activities/:activityId', (req, res) => {
  receivedActivities.push(req.body)
  res.status(200).json({ id: `reply-${receivedActivities.length}` })
})
await new Promise<void>((res) => mockApp.listen(MOCK_CHANNEL_PORT, res))
console.log(`Mock channel listening on ${MOCK_CHANNEL_PORT}`)

// Real pipeline -- same modules and construction as index.ts/ipc-handlers.ts.
const serverPath = resolve(process.cwd(), process.env.OBSIDIAN_MCP_SERVER_PATH!)
const vaultPath = resolve(process.cwd(), process.env.OBSIDIAN_VAULT_PATH!)
const secondBrain = await createSecondBrainAgent(
  process.env.ANTHROPIC_API_KEY!,
  process.env.CLAUDE_MODEL!,
  serverPath,
  vaultPath
)
const memory = createMemoryAgent(process.env.ANTHROPIC_API_KEY!, process.env.CLAUDE_MODEL!)
const scheduler = createSchedulerAgent(process.env.ANTHROPIC_API_KEY!, process.env.CLAUDE_MODEL!)

const adapter = createTeamsAdapter({
  TEAMS_ENABLED: true,
  TEAMS_BOT_APP_ID: undefined,
  TEAMS_BOT_APP_PASSWORD: undefined,
  TEAMS_BOT_TENANT_ID: undefined,
  TEAMS_BOT_PORT: BOT_PORT
})
const registry = createTeamsConversationRegistry(
  process.env.ANTHROPIC_API_KEY!,
  process.env.CLAUDE_MODEL!,
  secondBrain,
  memory,
  scheduler
)
const handler = createTeamsHandler(registry)

const botApp = express()
botApp.use(express.json()) // CloudAdapter.process() expects req.body already parsed
botApp.post('/api/messages', async (req, res) => {
  await adapter.process(req, res, (context) => handler.run(context))
})
await new Promise<void>((res) => botApp.listen(BOT_PORT, res))
console.log(`Bot listening on ${BOT_PORT}`)

function makeActivity(text: string, conversationType: string, mentioned: boolean) {
  return {
    type: 'message',
    id: `activity-${Date.now()}`,
    timestamp: new Date().toISOString(),
    serviceUrl: `http://localhost:${MOCK_CHANNEL_PORT}`,
    channelId: 'test',
    from: { id: 'user-1', name: 'Test User' },
    conversation: { id: 'conversation-1', conversationType, name: 'Test Group Chat' },
    recipient: { id: BOT_ID, name: 'JARVIS' },
    text,
    entities: mentioned
      ? [{ type: 'mention', text: '<at>JARVIS</at>', mentioned: { id: BOT_ID, name: 'JARVIS' } }]
      : []
  }
}

async function post(activity: unknown) {
  const response = await fetch(`http://localhost:${BOT_PORT}/api/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(activity)
  })
  console.log('  -> POST status:', response.status)
}

console.log('\n--- Test 1: mentioned, in a group chat (should respond) ---')
receivedActivities.length = 0
await post(makeActivity('<at>JARVIS</at> what does my MOC say about JARVIS? Keep it brief.', 'groupChat', true))
await new Promise((r) => setTimeout(r, 20000))
console.log('Replies received:', receivedActivities.length)
console.log(JSON.stringify(receivedActivities, null, 2))

console.log('\n--- Test 2: NOT mentioned, in a group chat (should stay silent) ---')
receivedActivities.length = 0
await post(makeActivity('just chatting, not talking to the bot', 'groupChat', false))
await new Promise((r) => setTimeout(r, 3000))
console.log('Replies received (expect 0):', receivedActivities.length)

console.log('\n--- Test 3: mentioned, but NOT a group chat (personal 1:1 -- should stay silent per v1 scope) ---')
receivedActivities.length = 0
await post(makeActivity('<at>JARVIS</at> hello', 'personal', true))
await new Promise((r) => setTimeout(r, 3000))
console.log('Replies received (expect 0):', receivedActivities.length)

await secondBrain.close()
process.exit(0)
