import Anthropic from '@anthropic-ai/sdk'

export type ToolCallHandler = (info: { name: string; input: unknown }) => void

export interface ToolLoopAgent {
  converse: (userText: string, onToolCall?: ToolCallHandler) => Promise<string>
}

/**
 * Generic Claude tool-use loop, shared by JARVIS (the orchestrator) and the
 * Second Brain subagent: send messages, execute any tool_use blocks via
 * callTool, feed tool_results back, repeat until end_turn. Owns one running
 * conversation history for the lifetime of the returned agent.
 */
export function createToolLoopAgent(
  client: Anthropic,
  model: string,
  systemPrompt: string,
  tools: Anthropic.Tool[],
  callTool: (name: string, input: unknown) => Promise<string>
): ToolLoopAgent {
  const history: Anthropic.MessageParam[] = []

  return {
    async converse(userText, onToolCall) {
      history.push({ role: 'user', content: userText })

      while (true) {
        const response = await client.messages.create({
          model,
          max_tokens: 8192,
          system: systemPrompt,
          tools,
          messages: history
        })

        history.push({ role: 'assistant', content: response.content })

        // Truncation must fail loudly, not silently: a max_tokens cutoff can
        // land mid tool_use block (e.g. a tool call generating a full script
        // as one of its inputs), which has no text block at all -- returning
        // '' in that case looks indistinguishable from a genuinely empty
        // answer instead of the truncation it actually was.
        if (response.stop_reason === 'max_tokens') {
          throw new Error(
            'Claude response was truncated (hit the max_tokens limit) before completing a tool call or answer.'
          )
        }

        if (response.stop_reason !== 'tool_use') {
          const textBlock = response.content.find(
            (block): block is Anthropic.TextBlock => block.type === 'text'
          )
          return textBlock?.text ?? ''
        }

        const toolResults: Anthropic.ToolResultBlockParam[] = []
        for (const block of response.content) {
          if (block.type !== 'tool_use') continue
          onToolCall?.({ name: block.name, input: block.input })
          try {
            const result = await callTool(block.name, block.input)
            toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: result })
          } catch (error) {
            toolResults.push({
              type: 'tool_result',
              tool_use_id: block.id,
              content: error instanceof Error ? error.message : String(error),
              is_error: true
            })
          }
        }

        history.push({ role: 'user', content: toolResults })
      }
    }
  }
}
