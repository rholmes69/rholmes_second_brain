import Anthropic from '@anthropic-ai/sdk'
import { ChatClient } from './llm-client'

export type ToolCallHandler = (info: { name: string; input: unknown }) => void
export type ProviderHandler = (provider: 'anthropic' | 'ollama') => void

export interface ToolLoopAgent {
  converse: (userText: string, onToolCall?: ToolCallHandler, onProvider?: ProviderHandler) => Promise<string>
}

/**
 * Generic tool-use loop, shared by JARVIS (the orchestrator) and the Second
 * Brain subagent: send messages, execute any tool_use blocks via callTool,
 * feed tool_results back, repeat until end_turn. Owns one running
 * conversation history for the lifetime of the returned agent.
 *
 * Provider-agnostic: chatClient may answer via Claude or (on a quota/billing
 * fallback) a local Ollama model -- see llm-client.ts. Either way the result
 * is normalized to Anthropic's content-block shape, so this loop's logic
 * doesn't change based on who actually answered.
 */
export function createToolLoopAgent(
  chatClient: ChatClient,
  // A plain string for a fixed prompt, or a thunk re-evaluated on every request
  // for per-turn context (e.g. the current date) -- the system field is sent
  // fresh on each call, so a thunk stays current without polluting the
  // conversation history.
  systemPrompt: string | (() => string),
  // A fixed list, or a thunk re-evaluated per request (manager-mode tools
  // appear only while a chat is in manager mode -- added 2026-12-14).
  tools: Anthropic.Tool[] | (() => Anthropic.Tool[]),
  callTool: (name: string, input: unknown) => Promise<string>
): ToolLoopAgent {
  const history: Anthropic.MessageParam[] = []

  return {
    async converse(userText, onToolCall, onProvider) {
      history.push({ role: 'user', content: userText })

      while (true) {
        const response = await chatClient.create({
          system: typeof systemPrompt === 'function' ? systemPrompt() : systemPrompt,
          tools: typeof tools === 'function' ? tools() : tools,
          messages: history
        })
        onProvider?.(response.provider)

        history.push({ role: 'assistant', content: response.content })

        // Truncation must fail loudly, not silently: a max_tokens cutoff can
        // land mid tool_use block (e.g. a tool call generating a full script
        // as one of its inputs), which has no text block at all -- returning
        // '' in that case looks indistinguishable from a genuinely empty
        // answer instead of the truncation it actually was.
        if (response.stop_reason === 'max_tokens') {
          throw new Error(
            'Model response was truncated (hit the max_tokens limit) before completing a tool call or answer.'
          )
        }

        if (response.stop_reason !== 'tool_use') {
          const textBlock = response.content.find(
            (block): block is Anthropic.TextBlock => block.type === 'text'
          )
          const text = textBlock?.text ?? ''
          // The local Ollama fallback model occasionally ends a turn with no
          // tool call and no text at all (seen live on compound multi-step
          // asks it couldn't quite follow) -- surface that plainly instead of
          // a silent blank reply, which reads as the whole app being broken.
          if (!text && response.provider === 'ollama') {
            return "(The local fallback model didn't return a usable answer for that -- try a simpler, single-step request, or wait until Claude access is back.)"
          }
          return text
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
