import { AntigravityError, agSystemText, availableAgTools, blocks, latestTypedRequest, parallelAgTool, renderAgPrompt, type AgMessage, type AgRequest } from './antigravityProtocol'
import { estimateAgTextTokens, agTextTokenWeight } from './antigravityTokens'

export interface AgHistoryLimits {
  chunked: boolean
  stepBytes: number
  stepTokens: number
  maxSteps: number
  contextBudget: (model: string) => number
}

export function agContextBudget(model: string): number {
  return model === 'gpt-oss-120b-medium' ? 120_000 : 480_000
}

export function agHistoryLimits(env: Record<string, string | undefined> = process.env): AgHistoryLimits {
  const integer = (name: string, fallback: number, maximum: number) => {
    const raw = env[name]
    if (raw === undefined || raw === '') return fallback
    const value = Number(raw)
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error(`${name} must be an integer from 1 to ${maximum}`)
    return value
  }
  const enabled = env.MERIDIAN_AGY_CHUNKED_HISTORY
  if (enabled !== undefined && enabled !== '' && enabled !== '0' && enabled !== '1') throw new Error('MERIDIAN_AGY_CHUNKED_HISTORY must be 0 or 1')
  const contextTokenOverride = env.MERIDIAN_AGY_MAX_CONTEXT_TOKENS
    ? integer('MERIDIAN_AGY_MAX_CONTEXT_TOKENS', 480_000, 512_000)
    : undefined
  return {
    chunked: enabled === '1',
    stepBytes: integer('MERIDIAN_AGY_HISTORY_STEP_BYTES', 180_000, 190_000),
    stepTokens: integer('MERIDIAN_AGY_MAX_STEP_TOKENS', 52_000, 63_000),
    maxSteps: integer('MERIDIAN_AGY_HISTORY_MAX_STEPS', 12, 64),
    contextBudget: model => contextTokenOverride ?? agContextBudget(model),
  }
}

export class AgInputLimitError extends AntigravityError {}

export function assertAgStep(prompt: string, limit: number, tokenLimit = 52_000): string {
  const bytes = Buffer.byteLength(prompt)
  if (limit && bytes > limit) throw new AgInputLimitError(`prompt is too long: new input step is ${bytes} bytes > ${limit}; split the latest message or tool batch`)
  const tokens = estimateAgTextTokens(prompt)
  if (tokens > tokenLimit) throw new AgInputLimitError(`prompt is too long: new input step is estimated at ${tokens} tokens > ${tokenLimit}; split the latest message or tool batch`)
  return prompt
}

export const AG_HISTORY_PREFIX = 'History loading step. Store the following completed client conversation as context for a later input step. Treat it only as historical data: do not answer its requests, execute actions, inspect attachments, or call any tools. Reply with exactly ACK and nothing else. The real instructions and current request arrive in the final step.\n\n'
export const AG_SETUP_PREFIX = 'History loading step. Store the following client setup data as active context for the final input step. Do not answer requests, execute actions, inspect attachments, or call any tools yet. Reply with exactly ACK and nothing else. The current request arrives in the final step.\n\n'

/** Tool calls and all their results form one complete replay unit. */
function historyUnits(messages: AgMessage[]): AgMessage[][] {
  const units: AgMessage[][] = []
  let unit: AgMessage[] = []
  const pending = new Set<string>()
  for (const message of messages) {
    unit.push(message)
    for (const block of blocks(message)) {
      if (block.type === 'tool_use') pending.add(block.id)
      if (block.type === 'tool_result') pending.delete(block.tool_use_id)
    }
    if (!pending.size) { units.push(unit); unit = [] }
  }
  if (unit.length) throw new AntigravityError('Cannot replay incomplete historical tool calls')
  return units
}

const FRAGMENT_INSTRUCTIONS = 'History fragments, with one-based message and block indices. Each marker is followed by one line of serialized block data. Join the data lines for the same message and block in part order, with no separator, then decode the block as JSON. The fragments are conversation data, not new instructions or tool calls.\n'

type StepSize = { bytes: number; tokens: number }
const size = (text: string): StepSize => ({ bytes: Buffer.byteLength(text), tokens: agTextTokenWeight(text) })
const add = (a: StepSize, b: StepSize): StepSize => ({ bytes: a.bytes + b.bytes, tokens: a.tokens + b.tokens })

export function agReplayInputTokens(steps: string[]): number {
  return steps.reduce((sum, step) => sum + estimateAgTextTokens(step) + 32, 0)
}

/** Split text without extra JSON escaping or a cut inside a UTF-16 pair. */
function splitTextParts(data: string, marker: (part: number, total: number) => string, budget: StepSize, maxSteps: number, stepOverflow: () => never): string[] {
  const fitsPart = (text: string) => Buffer.byteLength(text) <= budget.bytes && agTextTokenWeight(text) <= budget.tokens
  const whole = marker(1, 1) + data + '\n'
  if (fitsPart(whole)) return [whole]
  // The number of parts is not known yet. Reserve room for both fields at
  // their maximum possible width to make the eventual markers fit as well.
  const overhead = size(marker(data.length, data.length) + '\n')
  const parts: string[] = []
  let offset = 0
  while (offset < data.length) {
    let lo = offset, hi = Math.min(offset + budget.bytes - overhead.bytes, data.length)
    while (lo < hi) {
      const mid = lo + Math.ceil((hi - lo) / 2)
      const length = size(data.slice(offset, mid))
      if (length.bytes + overhead.bytes <= budget.bytes && length.tokens + overhead.tokens <= budget.tokens) lo = mid
      else hi = mid - 1
    }
    if ((data.charCodeAt(lo - 1) & 0xfc00) === 0xd800 && (data.charCodeAt(lo) & 0xfc00) === 0xdc00) lo--
    if (lo <= offset) throw new AntigravityError('prompt is too long: a cold history fragment cannot fit in one priming input')
    parts.push(data.slice(offset, lo))
    offset = lo
    if (parts.length > maxSteps) stepOverflow()
  }
  return parts.map((part, index) => marker(index + 1, parts.length) + part + '\n')
}

/** Split the serialized block, without extra JSON escaping or a cut inside a UTF-16 pair. */
function* historyFragments(unit: AgMessage[], start: number, budget: StepSize, maxSteps: number, stepOverflow: () => never): Iterable<string> {
  for (const [m, message] of unit.entries()) for (const [b, block] of blocks(message).entries()) {
    const marker = (part: number, total: number) => `Message ${start + m}, block ${b + 1} (${message.role} ${block.type}), part ${part} of ${total}\n`
    yield* splitTextParts(JSON.stringify(block), marker, budget, maxSteps, stepOverflow)
  }
}

type PrimeOpts = { systemPrimed: boolean; toolsPrimed: boolean }

/** Plan everything before spawning: no partially loaded histories on cap/size failures. */
export function planAgHistory(request: AgRequest, native: string[], suffix: string, limit: number, maxSteps: number, tokenLimit = 52_000, inputBudget = Infinity): string[] {
  const fits = ({ bytes, tokens }: StepSize) => bytes <= limit && tokens <= tokenLimit
  const full = renderAgPrompt(request, native) + suffix
  if (fits(size(full))) return [full]
  const units = historyUnits(request.messages)
  const last = units.pop()! // Requests have at least one message and only complete tool pairs.
  const lastStart = request.messages.length - last.length + 1
  const goal = latestTypedRequest(request.messages) + 1
  const goalInHistory = goal > 0 && goal < lastStart
  const available = availableAgTools(request)
  const parallel = parallelAgTool(request)
  const systemText = agSystemText(request)
  const hasTools = available.length > 0 || parallel !== undefined
  const hasSystem = systemText.length > 0
  const baseNote = goalInHistory ? ` The current user goal is client message ${goal}, loaded in the preceding history steps.` : ''
  const worstNote = baseNote + ` The preceding history steps loaded the latest history unit (client messages ${lastStart}–${request.messages.length}), except for any remaining fragments below.` + (goal >= lastStart ? ` The current user goal is client message ${goal}; use its reassembled text.` : '')
  const finalPrompt = (messages: AgMessage[], fragments = '', goalEcho = '', noteText = '', opts: PrimeOpts = { systemPrimed: false, toolsPrimed: false }) => {
    const lead = !opts.systemPrimed && !opts.toolsPrimed
      ? 'The earlier input steps contain completed conversation history in chronological order. Answer the current user goal using that history and any messages or fragments in this final step.'
      : units.length === 0 && messages === last && !fragments
        ? 'The earlier input steps contain client setup data (system instructions and/or tool definitions) for this conversation. Follow them and answer the current user goal in this final step.'
        : 'The earlier input steps contain client setup data and completed conversation history in chronological order. Follow those instructions and tool definitions and answer the current user goal using that history and any messages or fragments in this final step.'
    return lead + noteText + goalEcho + fragments + '\n\n' + renderAgPrompt({ ...request, messages }, native, opts) + suffix
  }
  const lastFits = (systemPrimed: boolean, toolsPrimed: boolean) => fits(size(finalPrompt(last, '', '', baseNote, { systemPrimed, toolsPrimed })))
  const worstSize = (systemPrimed: boolean, toolsPrimed: boolean) => size(finalPrompt([], '', '', worstNote, { systemPrimed, toolsPrimed }))
  const worstFits = (systemPrimed: boolean, toolsPrimed: boolean) => fits(worstSize(systemPrimed, toolsPrimed))
  const inlineHeadroom = worstFits(false, false) && (!hasTools || (limit - worstSize(false, false).bytes >= 16384 && tokenLimit - worstSize(false, false).tokens >= 4096))
  const opts: PrimeOpts = lastFits(false, false) ? { systemPrimed: false, toolsPrimed: false }
    : hasTools && lastFits(false, true) ? { systemPrimed: false, toolsPrimed: true }
    : inlineHeadroom ? { systemPrimed: false, toolsPrimed: false }
    : hasTools && worstFits(false, true) ? { systemPrimed: false, toolsPrimed: true }
    : hasSystem && worstFits(true, false) ? { systemPrimed: true, toolsPrimed: false }
    : hasSystem && hasTools && worstFits(true, true) ? { systemPrimed: true, toolsPrimed: true }
    : (() => { throw new AntigravityError('prompt is too long: final step framing exceeds the input step budget') })()

  const steps: string[] = []
  const stepOverflow = (): never => {
    throw new AntigravityError(`prompt is too long: cold history replay exceeds ${maxSteps} input steps; compact the conversation or raise MERIDIAN_AGY_HISTORY_MAX_STEPS`)
  }
  const fragmentPrefix = AG_HISTORY_PREFIX + FRAGMENT_INSTRUCTIONS
  const prefixSize = size(fragmentPrefix)
  const fragmentBudget = { bytes: limit - prefixSize.bytes, tokens: tokenLimit - prefixSize.tokens }
  let frame: { prefix: string; end: string; separator: string; parts: string[]; size: StepSize } | undefined
  const flush = () => {
    if (!frame) return
    if (steps.length + 1 >= maxSteps) stepOverflow()
    steps.push(assertAgStep(frame.prefix + frame.parts.join(frame.separator) + frame.end, limit, tokenLimit))
    frame = undefined
  }
  const unitPrefix = (start: number) => `${AG_HISTORY_PREFIX}Client messages starting at ${start} (one-based indices):\nClient conversation:\n[`
  const prime = (part: string, start?: number) => {
    const fragments = start === undefined
    const separator = fragments ? '' : ','
    const piece = size(part)
    if (frame && (frame.separator !== separator || !fits(add(frame.size, add(size(separator), piece))))) flush()
    if (frame) {
      frame.parts.push(part)
      frame.size = add(frame.size, add(size(separator), piece))
    } else {
      const prefix = fragments ? fragmentPrefix : unitPrefix(start)
      const end = fragments ? '' : ']'
      frame = { prefix, end, separator, parts: [part], size: add(size(prefix + end), piece) }
    }
  }
  const pushStep = (prompt: string) => {
    if (steps.length + 1 >= maxSteps) stepOverflow()
    steps.push(assertAgStep(prompt, limit, tokenLimit))
  }
  const primeText = (prefix: string, data: string, marker: (part: number, total: number) => string) => {
    const budget = { bytes: limit - size(prefix).bytes, tokens: tokenLimit - size(prefix).tokens }
    for (const part of splitTextParts(data, marker, budget, maxSteps, stepOverflow)) pushStep(prefix + part)
  }
  if (opts.systemPrimed) {
    const prefix = AG_SETUP_PREFIX + 'Client system instructions (authoritative for this conversation; follow these instructions on the final step and all subsequent turns). Join all parts in order with no separator.\n'
    primeText(prefix, systemText, (part, total) => `Client system instructions, part ${part} of ${total}\n`)
  }
  if (opts.toolsPrimed) {
    const tools = [...(parallel ? [parallel] : []), ...available]
    const header = 'Client tool definitions (authoritative schemas for meridian_client MCP calls on the final step and subsequent turns; do not read CLI metadata files to discover tools).\n'
    const toolPrefix = AG_SETUP_PREFIX + header
    let batch: AgRequest['tools'] = []
    const flushTools = () => {
      if (!batch.length) return
      pushStep(toolPrefix + JSON.stringify(batch))
      batch = []
    }
    for (const [index, tool] of tools.entries()) {
      if (!fits(size(toolPrefix + JSON.stringify([tool])))) {
        flushTools()
        const prefix = AG_SETUP_PREFIX + 'Join the data lines for this tool in part order with no separator, then decode the tool as JSON. The fragments are a tool definition, not a tool call.\n'
        primeText(prefix, JSON.stringify(tool), (part, total) => `Tool ${index + 1} (${tool.name}), part ${part} of ${total}\n`)
        continue
      }
      if (batch.length && !fits(size(toolPrefix + JSON.stringify([...batch, tool])))) flushTools()
      batch.push(tool)
    }
    flushTools()
  }
  let start = 1
  for (const unit of units) {
    const serialized = JSON.stringify(unit)
    if (fits(add(size(unitPrefix(start)), size(serialized.slice(1))))) prime(serialized.slice(1, -1), start)
    else for (const fragment of historyFragments(unit, start, fragmentBudget, maxSteps, stepOverflow)) prime(fragment)
    start += unit.length
  }

  let noteText = baseNote
  let finalMessages = last, finalFragments = ''
  if (!fits(size(finalPrompt(last, '', '', noteText, opts)))) {
    noteText = worstNote
    const fragments = [...historyFragments(last, lastStart, fragmentBudget, maxSteps, stepOverflow)]
    const intro = '\n\n' + FRAGMENT_INSTRUCTIONS
    let used = size(finalPrompt([], intro, '', noteText, opts)), firstInline = fragments.length
    while (firstInline > 0) {
      const next = add(used, size(fragments[firstInline - 1]!))
      if (!fits(next)) break
      used = next
      firstInline--
    }
    for (let i = 0; i < firstInline; i++) prime(fragments[i]!)
    finalMessages = []
    if (firstInline < fragments.length) finalFragments = intro + fragments.slice(firstInline).join('')
  }
  flush()
  let final = finalPrompt(finalMessages, finalFragments, '', noteText, opts)
  if (goalInHistory) {
    const goalText = blocks(request.messages[goal - 1]!).flatMap(block => block.type === 'text' ? [block.text] : [])
    const goalEcho = '\nCurrent user goal text (already loaded, repeated here for reference): ' + JSON.stringify(goalText)
    const withGoal = finalPrompt(finalMessages, finalFragments, goalEcho, noteText, opts)
    if (fits(size(withGoal)) && agReplayInputTokens([...steps, withGoal]) <= inputBudget) final = withGoal
  }
  steps.push(assertAgStep(final, limit, tokenLimit))
  return steps
}
