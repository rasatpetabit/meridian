import { afterEach, describe, expect, it } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { AntigravityRuntime } from "../proxy/backends/antigravityRuntime"
import { createAntigravityServer } from "../proxy/backends/antigravity"
import { blocks, parseAgRequest, renderAgPrompt, type AgBlock, type AgMessage } from "../proxy/backends/antigravityProtocol"
import { agHistoryLimits, agReplayInputTokens, planAgHistory } from "../proxy/backends/antigravityHistory"
import { estimateAgTextTokens } from "../proxy/backends/antigravityTokens"
import { DEFAULT_PROXY_CONFIG } from "../proxy/types"

const executable = fileURLToPath(new URL("./fixtures/agy-cli.cjs", import.meta.url))
const cleanup: (() => Promise<void>)[] = []
const saved = { ...process.env }
afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop()
  for (const key of Object.keys(process.env)) if (key.startsWith("MERIDIAN_AGY_")) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})
const tools = [{ name: "lookup", input_schema: { type: "object", properties: { key: { type: "string" } } } }]
const text = (content: string): AgMessage => ({ role: "user", content })
const assistant = (content: string): AgMessage => ({ role: "assistant", content })
const historicalPairs = (count: number, payload: string): AgMessage[] =>
  Array.from({ length: count }, (_, i): AgMessage[] => [
    { role: "assistant", content: [{ type: "tool_use", id: `tool_${i}`, name: "lookup", input: { key: String(i) } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: `tool_${i}`, content: payload }] },
  ]).flat()
const unpack = (prompt: string): AgMessage[] => JSON.parse(prompt.split("Client conversation:\n").at(-1)!)
// Pi sends all three calls in one assistant message and all results together.
const batch = historicalPairs(3, "LATEST_RESULT").flatMap(blocks)
const compactedHistory: AgMessage[] = [text("COMPACTION_SUMMARY " + "s".repeat(293703)),
  { role: "assistant", content: batch.flatMap(block => block.type === "tool_use" ? [{ ...block, input: { key: "x".repeat(36667) } }] : []) },
  { role: "user", content: batch.filter(block => block.type === "tool_result") },
]
const largeSystem = "SYSTEM_INSTRUCTIONS " + "i".repeat(60000)
const model = "fixture-model"
function plan(messages: AgMessage[], system?: string, max_tokens = 128) {
  const limits = agHistoryLimits({})
  return planAgHistory(parseAgRequest({ model, messages, tools, system, max_tokens }), [], "", limits.stepBytes, limits.maxSteps, limits.stepTokens)
}
function expectBounded(prompts: string[]) {
  const { stepBytes, stepTokens } = agHistoryLimits({})
  for (const prompt of prompts) {
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(stepBytes)
    expect(estimateAgTextTokens(prompt)).toBeLessThanOrEqual(stepTokens)
  }
}
function reassemble(prompts: string[], message: number, block: number): AgBlock {
  const pattern = new RegExp(`^Message ${message}, block ${block} \\([^)]+\\), part (\\d+) of (\\d+)\\n([^\\n]*)$`, "gm")
  const parts = prompts.flatMap(prompt => [...prompt.matchAll(pattern)])
  expect(parts.length).toBeGreaterThan(1)
  for (const [index, part] of parts.entries()) {
    expect([Number(part[1]), Number(part[2])]).toEqual([index + 1, parts.length])
  }
  return JSON.parse(parts.map(part => part[3]).join(""))
}
function expectPairs(messages: AgMessage[]) {
  const pending = new Set<string>()
  for (const message of messages) for (const block of blocks(message)) {
    if (block.type === "tool_use") pending.add(block.id)
    if (block.type === "tool_result") expect(pending.delete(block.tool_use_id)).toBe(true)
  }
  expect(pending.size).toBe(0)
}

async function fixture(priming?: string, persist = false) {
  const directory = await mkdtemp(join(tmpdir(), "agy-context-budget-"))
  const path = join(directory, "steps.jsonl")
  const runtime = new AntigravityRuntime({ executable, allowToolBridge: true, turnTimeoutMs: 5000, statePath: persist ? join(directory, "state.sqlite") : undefined })
  runtime.childEnv.AGY_FIXTURE_CONTEXT_LOG = path
  if (priming) runtime.childEnv.AGY_FIXTURE_CONTEXT_PRIMING = priming
  const backend = createAntigravityServer({ ...DEFAULT_PROXY_CONFIG, backend: "antigravity" }, runtime)
  cleanup.push(backend.closeBackend, () => rm(directory, { recursive: true, force: true }))
  const send = (messages: AgMessage[], options: { system?: string; max_tokens?: number } = {}) => backend.app.fetch(new Request("http://local/v1/messages", {
    method: "POST", body: JSON.stringify({ model, tools, max_tokens: 128, messages, ...options }),
  }))
  const steps = async (): Promise<{ pid: number; prompt: string }[]> =>
    (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line))
  return { send, steps, runtime }
}

describe("Antigravity context budgeting", () => {
  it("defaults to one bounded cold input with the newest request and intact tool pairs", async () => {
    const { send, steps } = await fixture()
    const result = await send([text("EARLIEST"), ...historicalPairs(48, "\u6f22".repeat(1700)), assistant("Done"), text("SKIP_TOOLS CURRENT_TAIL")])
    expect(result.status).toBe(200)
    const prompts = await steps()
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.prompt).toContain("CURRENT_TAIL")
    expect(prompts[0]!.prompt).toContain("omitted")
    expect(Buffer.byteLength(prompts[0]!.prompt)).toBeLessThanOrEqual(190000)
    expect(estimateAgTextTokens(prompts[0]!.prompt)).toBeLessThanOrEqual(52000)
    expectPairs(unpack(prompts[0]!.prompt))
  })

  it("keeps the user's goal when a long run of short tool pairs has no newer typed request", async () => {
    process.env.MERIDIAN_AGY_MAX_PROMPT_BYTES = "5000"
    const { send, steps } = await fixture()
    const result = await send([text("ORIGINAL_GOAL"), ...historicalPairs(64, "short result")])
    expect(result.status).toBe(200)
    const frames = await steps()
    const messages = unpack(frames[0]!.prompt)
    expect(frames).toHaveLength(1)
    expect(Buffer.byteLength(frames[0]!.prompt)).toBeLessThanOrEqual(5000)
    expect(frames[0]!.prompt).toContain("ORIGINAL_GOAL")
    expect(frames[0]!.prompt).toContain("tool_63")
    expect(frames[0]!.prompt).not.toContain("tool_0")
    expectPairs(messages)
  })

  it("restarts at the estimated warm context cap, then resumes with only new input", async () => {
    process.env.MERIDIAN_AGY_MAX_CONTEXT_TOKENS = "16000"
    const { send, steps } = await fixture()
    const messages: AgMessage[] = []
    for (let i = 0; i < 7; i++) {
      messages.push(text(i === 6 ? "SKIP_TOOLS tiny continuation" : `SKIP_TOOLS turn-${i} ` + "a".repeat(10000)))
      const response = await send(messages)
      expect(response.status).toBe(200)
      const answer = await response.json() as { content: { text: string }[] }
      messages.push(assistant(answer.content[0]!.text))
    }
    const frames = await steps()
    expect(frames).toHaveLength(7)
    expect(frames[0]!.pid).toBe(frames[1]!.pid)
    expect(frames[0]!.prompt).toContain("The JSON below is the client's conversation history.")
    expect(unpack(frames[1]!.prompt)).toHaveLength(1)
    expect(frames[1]!.prompt).toContain("The JSON below contains new messages for this ongoing client conversation.")
    expect(frames[1]!.prompt).toContain("completed tool calls in the same Antigravity conversation are part of the client's history")
    expect(frames[5]!.pid).not.toBe(frames[0]!.pid)
    expect(frames[6]!.pid).toBe(frames[5]!.pid)
    expect(unpack(frames[6]!.prompt)).toEqual([{ role: "user", content: [{ type: "text", text: "SKIP_TOOLS tiny continuation" }] }])
  })

  it("only loads cold history in multiple steps when explicitly enabled", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const { send, steps, runtime } = await fixture()
    const result = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), assistant("Done"), text("SKIP_TOOLS CURRENT_TAIL")])
    expect(result.status).toBe(200)
    const reply = await result.json() as { content: { type: string; text: string }[]; usage: { input_tokens: number } }
    expect(reply.content).toEqual([{ type: "text", text: "READY" }])
    expect(reply.usage.input_tokens).toBe(120)
    const frames = await steps()
    expect(frames.length).toBeGreaterThan(1)
    expect(new Set(frames.map(frame => frame.pid)).size).toBe(1)
    for (const frame of frames.slice(0, -1)) {
      expect(frame.prompt).toStartWith("History loading step.")
      expect(Buffer.byteLength(frame.prompt)).toBeLessThanOrEqual(180000)
      expectPairs(unpack(frame.prompt))
    }
    expect(frames.at(-1)!.prompt).toContain("CURRENT_TAIL")
    expect(runtime.requests[0]!.inputTokens).toBe(120 + 100 * (frames.length - 1))
  })

  it("carries the current goal and the latest tool batch into the final input", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const { send, steps } = await fixture("silent")
    const result = await send([text("CURRENT_GOAL"), ...historicalPairs(12, "x".repeat(24000))])
    expect(result.status).toBe(200)
    const frames = await steps()
    expect(frames.length).toBeGreaterThan(1)
    // The goal is primed in its original place, not moved after later pairs.
    expect(blocks(unpack(frames[0]!.prompt)[0]!)).toEqual([{ type: "text", text: "CURRENT_GOAL" }])
    const final = frames.at(-1)!.prompt
    expect(final).toContain("CURRENT_GOAL")
    expect(final).toContain("tool_11")
    expectPairs(unpack(final))
  })

  it("replays a Pi-sized compaction summary before the final complete tool batch", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const { send, steps } = await fixture()
    const options = { system: largeSystem, max_tokens: 65536 }
    const prompts = plan(compactedHistory, options.system, options.max_tokens)
    expect(prompts.length).toBeGreaterThanOrEqual(3)
    expectBounded(prompts)
    expect(reassemble(prompts.slice(0, -1), 1, 1)).toEqual(blocks(compactedHistory[0]!)[0]!)
    const final = prompts.at(-1)!
    expect(final).toContain("The current user goal is client message 1, loaded in the preceding history steps.")
    expect(final).toContain(largeSystem)
    expect(unpack(final)).toEqual(compactedHistory.slice(1))
    const result = await send(compactedHistory, options)
    expect(result.status).toBe(200)
    const reply = await result.json() as { content: AgBlock[] }
    expect(reply.content).toEqual([{ type: "text", text: "LATEST_RESULT|LATEST_RESULT|LATEST_RESULT" }])
    expect((await steps()).map(frame => frame.prompt)).toEqual(prompts)
  })

  it("primes large tool results and tool inputs in order without losing their JSON or text", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const content = [{ type: "text" as const, text: ('a"\\\n' + "😀").repeat(30000) }, { type: "text" as const, text: "end of result" }]
    const input = { key: "x".repeat(245000), nested: { quote: 'a"\\\n' } }
    const call: AgBlock = { type: "tool_use", id: "large", name: "lookup", input }
    const result: AgBlock = { type: "tool_result", tool_use_id: "large", content, is_error: true }
    const messages: AgMessage[] = [text("FIRST"), { role: "assistant", content: [call] }, { role: "user", content: [result] }, text("SKIP_TOOLS NEXT")]
    const { send, steps } = await fixture()
    expect((await send(messages)).status).toBe(200)
    const prompts = (await steps()).map(frame => frame.prompt)
    expectBounded(prompts)
    const priming = prompts.slice(0, -1)
    expect(reassemble(priming, 2, 1)).toEqual(call)
    expect(reassemble(priming, 3, 1)).toEqual(result)
    expect(priming.join("\n").lastIndexOf("Message 2, block 1")).toBeLessThan(priming.join("\n").indexOf("Message 3, block 1"))
    expect(prompts.at(-1)).toContain("NEXT")
  })

  it("refers to the primed part of the latest unit and retains its final fragments", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const [call, result] = historicalPairs(1, "x".repeat(260000))
    const { send, steps } = await fixture()
    const response = await send([text("SKIP_TOOLS CURRENT_GOAL"), call!, result!])
    expect(response.status).toBe(200)
    const prompts = (await steps()).map(frame => frame.prompt)
    expectBounded(prompts)
    const final = prompts.at(-1)!
    expect(final).toContain("latest history unit (client messages 2–3)")
    expect(final).toContain("Message 3, block 1 (user tool_result), part 2 of 2")
    expect(reassemble(prompts, 3, 1)).toEqual(blocks(result!)[0]!)
  })

  it("keeps the single-input trim for chunked replay over the context budget", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    process.env.MERIDIAN_AGY_MAX_CONTEXT_TOKENS = "90000"
    const { send, steps } = await fixture()
    const result = await send([...compactedHistory, text("SKIP_TOOLS NEWER_GOAL")])
    expect(result.status).toBe(200)
    const prompts = (await steps()).map(frame => frame.prompt)
    expect(prompts).toHaveLength(1)
    // The pre-existing single-input trim shortens or omits older content with an explicit note.
    expect(prompts[0]).toMatch(/omitted by Meridian|Older completed turns may have been omitted/)
    expect(prompts[0]).toContain("NEWER_GOAL")
  })

  it("falls back to the single-input trim when per-step headroom exceeds the context budget", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const messages = [text("x".repeat(260000)), text("SKIP_TOOLS NEWER_GOAL")]
    const full = parseAgRequest({ model, tools, max_tokens: 128, messages })
    process.env.MERIDIAN_AGY_MAX_CONTEXT_TOKENS = String(estimateAgTextTokens(renderAgPrompt(full)) + 128)
    const { send, steps } = await fixture()
    const response = await send(messages)
    expect(response.status).toBe(200)
    const prompts = (await steps()).map(frame => frame.prompt)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain("NEWER_GOAL")
  })

  it("references a primed goal instead of repeating it when only the complete history fits the context budget", () => {
    const messages = [text("CURRENT_GOAL " + "g".repeat(20000)), ...historicalPairs(2, "x".repeat(105000))]
    const request = parseAgRequest({ model, tools, max_tokens: 128, messages })
    const limits = agHistoryLimits({})
    const unbounded = planAgHistory(request, [], "", limits.stepBytes, limits.maxSteps, limits.stepTokens)
    expect(unbounded.at(-1)).toContain("CURRENT_GOAL")
    const inputBudget = agReplayInputTokens(unbounded) - 1000
    const bounded = planAgHistory(request, [], "", limits.stepBytes, limits.maxSteps, limits.stepTokens, inputBudget)
    expect(agReplayInputTokens(bounded)).toBeLessThanOrEqual(inputBudget)
    expect(bounded.slice(0, -1)).toEqual(unbounded.slice(0, -1))
    expect(bounded.at(-1)).toContain("The current user goal is client message 1, loaded in the preceding history steps.")
    expect(bounded.at(-1)).not.toContain("CURRENT_GOAL")
  })

  it("falls back to bounded cold trim when chunked planning exceeds the step count", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    process.env.MERIDIAN_AGY_HISTORY_MAX_STEPS = "1"
    const { send, steps } = await fixture()
    const messages = [text("OLD_GOAL " + "x".repeat(260000)), text("SKIP_TOOLS NEW_GOAL")]
    expect((await send(messages)).status).toBe(200)
    const frames = await steps()
    expect(frames).toHaveLength(1)
    expect(frames[0]!.prompt).toContain("omitted")
    expect(frames[0]!.prompt).toContain("NEW_GOAL")
    const result = await send(compactedHistory, { system: largeSystem, max_tokens: 65536 })
    expect(result.status).toBe(400)
    expect(await resultMessage(result)).toBe("prompt is too long: newest complete turn exceeds the estimated input token budget")
  })

  it("fits a 260,000-token ASCII history and 60 KB of system instructions in seven default-size steps", () => {
    const prompts = plan([text("x".repeat(1040000))], largeSystem, 65536)
    expect(prompts).toHaveLength(7)
    expectBounded(prompts)
    expect(prompts.at(-1)).toContain("The current user goal is client message 1;")
    expect(reassemble(prompts, 1, 1)).toEqual({ type: "text", text: "x".repeat(1040000) })
  })

  for (const [contextTokens, reuses] of [[52000, false], [60000, true]] as const) {
    it(`uses the input plus cache high-water mark for warm admission at ${contextTokens} tokens`, async () => {
      process.env.MERIDIAN_AGY_MAX_CONTEXT_TOKENS = String(contextTokens)
      const { send, steps } = await fixture()
      const initial = text("MULTISTEP_USAGE")
      expect((await send([initial])).status).toBe(200)
      expect((await send([initial, assistant("READY"), text("SKIP_TOOLS NEXT")])).status).toBe(200)
      const prompts = await steps()
      expect(prompts).toHaveLength(2)
      expect(prompts[1]!.pid === prompts[0]!.pid).toBe(reuses)
    })
  }

  it("retains the oversized newest-turn error with chunking off", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "0"
    const { send, steps } = await fixture()
    const result = await send(compactedHistory, { system: largeSystem, max_tokens: 65536 })
    expect(result.status).toBe(400)
    expect(await resultMessage(result)).toBe("prompt is too long: newest complete turn exceeds the estimated input token budget")
    await expect(steps()).rejects.toThrow("ENOENT")
  })

  for (const mode of ["rpc", "tool-frame", "no-marker"] as const) {
    it(`enforces the priming boundary for ${mode}`, async () => {
      process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
      const { send, steps } = await fixture(mode)
      const result = await send([text("EARLIEST"), ...historicalPairs(12, "x".repeat(24000)), text("SKIP_TOOLS CURRENT_TAIL")])
      if (mode === "rpc") {
        expect(result.status).toBe(200)
        const reply = await result.json() as { content: { type: string; text: string }[] }
        expect(reply.content).toEqual([{ type: "text", text: "READY" }])
      } else {
        expect(result.status).toBe(502)
        expect(await steps()).toHaveLength(1)
      }
    })
  }

  it("rejects a dense warm input that fits the byte guard but exceeds the step estimate", async () => {
    const { send, steps } = await fixture()
    expect((await send([text("SKIP_TOOLS first")])).status).toBe(200)
    const result = await send([text("SKIP_TOOLS first"), assistant("READY"), text("\u6f22".repeat(20000))])
    expect(result.status).toBe(400)
    expect(await steps()).toHaveLength(1)
  })

  it("rejects an oversized client tool result before the CLI can receive it", async () => {
    const { send } = await fixture()
    const messages = [text("Run lookup")]
    const first = await send(messages)
    expect(first.status).toBe(200)
    const reply = await first.json() as { content: { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }[] }
    const call = reply.content.find(block => block.type === "tool_use")!
    const result = await send([...messages, { role: "assistant", content: reply.content }, {
      role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "\u6f22".repeat(20000) }],
    }])
    expect(result.status).toBe(400)
    expect(await result.text()).toContain("estimated")
  })

  it("applies the step budget before starting a restored CLI process", async () => {
    const { send, steps, runtime } = await fixture(undefined, true)
    const history = [text("SKIP_TOOLS completed"), assistant("READY")]
    const native = runtime.nativeSessions!
    const workspace = await mkdtemp(join(native.directory, "conversation-"))
    native.save(parseAgRequest({ model: "fixture-model", tools, max_tokens: 128, messages: [...history, text("Next")] }), history, {
      conversationId: "11111111-1111-4111-8111-111111111111", workspace, count: history.length,
    })
    const response = await send([...history, text("\u6f22".repeat(20000))])
    expect(response.status).toBe(400)
    expect(runtime.restored).toBe(1)
    expect(await resultMessage(response)).toContain("estimated")
    await expect(steps()).rejects.toThrow("ENOENT")
  })
})

async function resultMessage(response: Response): Promise<string> {
  return (await response.json() as { error: { message: string } }).error.message
}
