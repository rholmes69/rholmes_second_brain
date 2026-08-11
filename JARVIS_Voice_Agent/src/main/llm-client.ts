import Anthropic from '@anthropic-ai/sdk'
import { loadLlmProvider, loadOllamaConfig } from './config'

export interface ChatCreateParams {
  system: string
  tools: Anthropic.Tool[]
  messages: Anthropic.MessageParam[]
}

export interface ChatResult {
  content: Anthropic.ContentBlock[]
  stop_reason: string | null
  provider: 'anthropic' | 'ollama'
}

export interface ChatClient {
  create(params: ChatCreateParams): Promise<ChatResult>
}

/**
 * True for Anthropic errors that mean "quota/billing exhausted," as opposed
 * to a transient blip or a genuine bug -- only these are worth silently
 * falling back to the local model for. 429 covers both classic rate limits
 * and the monthly workspace spend-cap cutoff; 402 covers payment-required.
 * Anything else (400s, 500s, network errors) surfaces normally so real bugs
 * don't get masked as "must be out of quota."
 */
function isQuotaExhausted(error: unknown): boolean {
  if (!(error instanceof Anthropic.APIError)) return false
  // 429/402 cover classic rate-limit and payment-required responses. But
  // verified live against a real exhausted account: Anthropic returns "credit
  // balance is too low" as a 400 invalid_request_error, not 429/402 -- so
  // status alone under-detects the exact case this fallback exists for.
  // Match on message content too, rather than trust status code alone.
  if (error.status === 429 || error.status === 402) return true
  const message = error.message?.toLowerCase() ?? ''
  return message.includes('credit balance') || message.includes('insufficient_quota')
}

/**
 * Creates a ChatClient for one Claude conversation (JARVIS itself, or one of
 * its subagents -- each owns its own client and history, same as before).
 * Reads LLM_PROVIDER once at call time so a live process picks up an .env
 * change on its next restart without any call site needing to know about it,
 * matching the existing lazy TTS_PROVIDER/STT_PROVIDER pattern in config.ts.
 *
 * - 'anthropic': Claude only, no fallback -- quota errors surface directly.
 * - 'ollama': local only -- skips Claude entirely, useful once you already
 *   know quota is out and don't want to pay for a doomed round-trip.
 * - 'auto' (default): tries Claude first, falls back to Ollama only on a
 *   quota/billing error.
 */
export function createChatClient(apiKey: string, model: string): ChatClient {
  const anthropic = new Anthropic({ apiKey })

  async function callAnthropic(params: ChatCreateParams): Promise<ChatResult> {
    const response = await anthropic.messages.create({
      model,
      max_tokens: 8192,
      system: params.system,
      tools: params.tools,
      messages: params.messages
    })
    return { content: response.content, stop_reason: response.stop_reason, provider: 'anthropic' }
  }

  async function callOllama(params: ChatCreateParams): Promise<ChatResult> {
    const ollama = loadOllamaConfig()
    if (!ollama.OLLAMA_HOST || !ollama.OLLAMA_MODEL) {
      throw new Error(
        'Local Ollama fallback requested but OLLAMA_HOST/OLLAMA_MODEL are not set in .env.'
      )
    }
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), ollama.OLLAMA_TIMEOUT * 1000)
    try {
      const res = await fetch(`${ollama.OLLAMA_HOST}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model: ollama.OLLAMA_MODEL,
          stream: false,
          messages: toOllamaMessages(params.system, params.messages),
          tools: params.tools.map((tool) => ({
            type: 'function',
            function: { name: tool.name, description: tool.description ?? '', parameters: tool.input_schema }
          }))
        })
      })
      if (!res.ok) {
        throw new Error(`Ollama request failed: ${res.status} ${res.statusText} -- ${await res.text()}`)
      }
      return fromOllamaResponse(
        await res.json(),
        params.tools.map((tool) => tool.name)
      )
    } finally {
      clearTimeout(timeout)
    }
  }

  return {
    async create(params) {
      const policy = loadLlmProvider()

      if (policy === 'ollama') return callOllama(params)
      if (policy === 'anthropic') return callAnthropic(params)

      // 'auto': Claude first, local fallback only on a quota/billing error.
      try {
        return await callAnthropic(params)
      } catch (error) {
        if (!isQuotaExhausted(error)) throw error
        console.warn(
          `[llm-client] Claude quota/billing error (${error instanceof Anthropic.APIError ? error.status : '?'}) -- falling back to local Ollama model.`
        )
        return callOllama(params)
      }
    }
  }
}

// --- Anthropic <-> Ollama translation ---------------------------------
//
// Ollama's /api/chat speaks an OpenAI-style shape (role + content string,
// assistant tool_calls, role:'tool' results) rather than Anthropic's
// content-block arrays. Translating in both directions here means
// agent-loop.ts and every caller stay untouched -- they only ever see
// Anthropic-shaped ChatResult, regardless of which provider actually answered.

function toOllamaMessages(
  system: string,
  messages: Anthropic.MessageParam[]
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [{ role: 'system', content: system }]

  for (const message of messages) {
    if (typeof message.content === 'string') {
      out.push({ role: message.role, content: message.content })
      continue
    }

    const textParts: string[] = []
    const toolCalls: Array<Record<string, unknown>> = []
    for (const block of message.content) {
      if (block.type === 'text') {
        textParts.push(block.text)
      } else if (block.type === 'tool_use') {
        toolCalls.push({ id: block.id, function: { name: block.name, arguments: block.input } })
      } else if (block.type === 'tool_result') {
        const text =
          typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '')
        out.push({ role: 'tool', content: text })
      }
    }
    if (textParts.length > 0 || toolCalls.length > 0) {
      const entry: Record<string, unknown> = { role: message.role, content: textParts.join('\n') }
      if (toolCalls.length > 0) entry.tool_calls = toolCalls
      out.push(entry)
    }
  }

  return out
}

interface OllamaChatResponse {
  message?: {
    content?: string
    tool_calls?: Array<{ id?: string; function: { name: string; arguments: unknown } }>
  }
}

function fromOllamaResponse(data: OllamaChatResponse, toolNames: string[]): ChatResult {
  const toolCalls = data.message?.tool_calls ?? []
  if (toolCalls.length > 0) {
    const content: Anthropic.ContentBlock[] = toolCalls.map((call, index) => ({
      type: 'tool_use',
      id: call.id ?? `ollama_${Date.now()}_${index}`,
      name: call.function.name,
      input: call.function.arguments as Record<string, unknown>
    })) as Anthropic.ContentBlock[]
    return { content, stop_reason: 'tool_use', provider: 'ollama' }
  }

  // Ollama's structured tool_calls field is empty -- but qwen2.5 (like many
  // models trained on Hermes-style function-calling data) sometimes falls
  // back to writing the call as inline text instead. Verified live, and
  // non-deterministic -- an identical request can go any of these ways:
  //   <tool_call>{"name": "consult_second_brain", "arguments": {...}}</tool_call>
  //   {"name": "consult_second_brain", "arguments": {...}}   (tags dropped)
  //   consult_memory {"prompt": "..."}   (bare tool name + args object, no
  //                                       name/arguments wrapper at all)
  // Without this, that raw text leaks straight into the user-visible reply
  // instead of actually running the tool. Parse it out defensively rather
  // than trust the structured field alone.
  const embedded = extractEmbeddedToolCalls(data.message?.content ?? '', toolNames)
  if (embedded.length > 0) {
    const content: Anthropic.ContentBlock[] = embedded.map((call, index) => ({
      type: 'tool_use',
      id: `ollama_embedded_${Date.now()}_${index}`,
      name: call.name,
      input: call.arguments
    })) as Anthropic.ContentBlock[]
    return { content, stop_reason: 'tool_use', provider: 'ollama' }
  }

  // Neither the structured field nor a recognized embedded pattern matched --
  // but the text can still be a mangled tool-call attempt with a misspelled
  // or hallucinated tool name (e.g. "consulta_memory {...}", seen live),
  // which extractEmbeddedToolCalls correctly refuses to match to a real tool
  // it can't run. Showing that raw fragment to the user reads as the app
  // being broken, not as an answer -- detect the shape and say so plainly
  // instead of passing it through.
  const rawText = data.message?.content ?? ''
  const looksLikeGarbledToolCall =
    /^\s*[\w.]*\s*\{[\s\S]*\}\s*$/.test(rawText) || /"arguments"\s*:/.test(rawText)
  const text = looksLikeGarbledToolCall
    ? "(The local fallback model tried to use a tool but botched the call -- try rephrasing, or wait until Claude access is back.)"
    : rawText

  const content: Anthropic.ContentBlock[] = [
    { type: 'text', text, citations: null } as unknown as Anthropic.ContentBlock
  ]
  return { content, stop_reason: 'end_turn', provider: 'ollama' }
}

// Given a JSON `{` at position `start` in `text`, returns the index of its
// matching closing `}` via brace-counting (handles nested objects, unlike a
// naive regex which stops at the first inner `}`), or -1 if unbalanced.
function findMatchingBrace(text: string, start: number): number {
  let depth = 0
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

// Scans free-form text for an embedded tool call in either of two shapes
// observed live from the local fallback model (see fromOllamaResponse):
//   1. {"name": "...", "arguments": {...}}  -- with or without <tool_call>
//      tags, which have been observed missing/malformed either way.
//   2. <toolName> {...}  -- a known tool name immediately followed by a JSON
//      object that IS the arguments directly, no name/arguments wrapper.
// Pattern 2 requires knowing the real tool names (`toolNames`) to avoid
// false-matching arbitrary "word {json}" text that isn't a tool call at all.
function extractEmbeddedToolCalls(
  text: string,
  toolNames: string[]
): Array<{ name: string; arguments: Record<string, unknown> }> {
  const found: Array<{ name: string; arguments: Record<string, unknown> }> = []
  let searchFrom = 0

  // Pattern 1: any {"name": ..., "arguments": {...}} JSON object.
  while (true) {
    const start = text.indexOf('{', searchFrom)
    if (start === -1) break
    const end = findMatchingBrace(text, start)
    if (end === -1) break // unbalanced -- give up rather than loop forever

    const candidate = text.slice(start, end + 1)
    searchFrom = end + 1
    try {
      const parsed = JSON.parse(candidate)
      if (parsed && typeof parsed.name === 'string' && parsed.arguments && typeof parsed.arguments === 'object') {
        found.push({ name: parsed.name, arguments: parsed.arguments })
      }
    } catch {
      // not valid JSON (or not this shape) -- keep scanning past it
    }
  }
  if (found.length > 0) return found

  // Pattern 2: a bare known tool name directly followed by a JSON object
  // (the arguments themselves, not wrapped). Only matches real tool names so
  // ordinary text can't be misread as a call.
  for (const name of toolNames) {
    const nameIndex = text.indexOf(name)
    if (nameIndex === -1) continue
    const afterName = text.slice(nameIndex + name.length)
    const braceOffset = afterName.search(/\S/) // first non-whitespace char after the name
    if (braceOffset === -1 || afterName[braceOffset] !== '{') continue

    const start = nameIndex + name.length + braceOffset
    const end = findMatchingBrace(text, start)
    if (end === -1) continue

    try {
      const parsedArgs = JSON.parse(text.slice(start, end + 1))
      if (parsedArgs && typeof parsedArgs === 'object') {
        found.push({ name, arguments: parsedArgs })
      }
    } catch {
      // not valid JSON -- not actually this pattern, skip
    }
  }

  return found
}
