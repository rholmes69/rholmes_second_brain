import express from 'express'
import { CloudAdapter, TeamsActivityHandler } from 'botbuilder'
import { TeamsConfig } from './config'

/** Single route: POST /api/messages, the Bot Framework convention every sample and the Emulator expect. */
export function startTeamsServer(config: TeamsConfig, adapter: CloudAdapter, handler: TeamsActivityHandler): void {
  const app = express()
  app.use(express.json()) // CloudAdapter.process() expects req.body already parsed

  app.post('/api/messages', async (req, res) => {
    await adapter.process(req, res, (context) => handler.run(context))
  })

  app.listen(config.TEAMS_BOT_PORT, () => {
    console.log(
      `Teams bot listening on http://localhost:${config.TEAMS_BOT_PORT}/api/messages ` +
        '(point a devtunnel or the Bot Framework Emulator at this)'
    )
  })
}
