import { afterEach, describe, expect, it } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { AntigravityRuntime } from "../proxy/backends/antigravityRuntime"
import { createAntigravityServer } from "../proxy/backends/antigravity"
import { agToolDigest, availableAgTools, blocks, parallelAgTool, parseAgRequest, renderAgPrompt, type AgBlock, type AgMessage } from "../proxy/backends/antigravityProtocol"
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

async function fixture(priming?: string, persist = false, idleConversationMs?: number) {
  const directory = await mkdtemp(join(tmpdir(), "agy-context-budget-"))
  const path = join(directory, "steps.jsonl")
  const runtime = new AntigravityRuntime({ executable, allowToolBridge: true, turnTimeoutMs: 5000, idleConversationMs, statePath: persist ? join(directory, "state.sqlite") : undefined })
  runtime.childEnv.AGY_FIXTURE_CONTEXT_LOG = path
  if (priming) runtime.childEnv.AGY_FIXTURE_CONTEXT_PRIMING = priming
  const backend = createAntigravityServer({ ...DEFAULT_PROXY_CONFIG, backend: "antigravity" }, runtime)
  cleanup.push(backend.closeBackend, () => rm(directory, { recursive: true, force: true }))
  const send = (messages: AgMessage[], options: { system?: string; max_tokens?: number; tools?: unknown; tool_choice?: unknown } = {}) => backend.app.fetch(new Request("http://local/v1/messages", {
    method: "POST", body: JSON.stringify({ model, tools, max_tokens: 128, messages, ...options }),
  }))
  const steps = async (): Promise<{ pid: number; prompt: string; conversationId?: string; followup?: boolean }[]> =>
    (await readFile(path, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
  return { send, steps, runtime, directory }
}
const pad = (label: string, bytes: number) => label + "x".repeat(Math.max(0, bytes - Buffer.byteLength(label)))
const fatTool = (name: string, bytes: number) => ({ name, description: name + "_" + "T".repeat(Math.max(0, bytes - name.length - 1)), input_schema: { type: "object", properties: { key: { type: "string" } } } })
function packedTools(prompts: string[]): unknown[] {
  return prompts.flatMap(prompt => {
    const at = prompt.indexOf("Client tool definitions (")
    if (at < 0) return []
    const jsonAt = prompt.indexOf("\n[", at)
    return JSON.parse(prompt.slice(jsonAt + 1)) as unknown[]
  })
}
function joinedMarked(prompts: string[], marker: string): string {
  const parts: string[] = []
  for (const prompt of prompts) {
    const at = prompt.indexOf(marker)
    if (at < 0) continue
    const lineEnd = prompt.indexOf("\n", at)
    const data = prompt.slice(lineEnd + 1)
    parts.push(data.endsWith("\n") ? data.slice(0, -1) : data)
  }
  return parts.join("")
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

  it("keeps an end-turn continuation warm when a folded Pi reminder disappears", async () => {
    const { send, steps } = await fixture()
    const original = "SKIP_TOOLS original goal"
    const initial = text("<system-reminder>temporary bootstrap</system-reminder>" + original)
    expect((await send([initial])).status).toBe(200)
    const next = text("SKIP_TOOLS next goal<system-reminder>new steering</system-reminder>")
    expect((await send([text(original), assistant("READY"), next])).status).toBe(200)
    const [first, second] = await steps()
    expect(first!.prompt).toContain("temporary bootstrap")
    expect(second!.pid).toBe(first!.pid)
    expect(blocks(unpack(second!.prompt)[0]!)).toEqual(blocks(next))
    expect(unpack(second!.prompt)).toHaveLength(1)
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

  for (const limit of ["step", "context"] as const) it(`replays a complete pending tool batch that exceeds the warm ${limit} budget`, async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    process.env.MERIDIAN_AGY_MAX_CONTEXT_TOKENS = "120000"
    const { send, steps, runtime } = await fixture()
    const messages = [text(limit === "context" ? "OCCUPANCY_TOOL:1:119000:100" : "Run lookup")]
    const first = await send(messages)
    expect(first.status).toBe(200)
    const reply = await first.json() as { content: AgBlock[] }
    const call = reply.content.find(block => block.type === "tool_use")!
    const owner = runtime.toolOwners.get(call.id)!
    const result: AgBlock = { type: "tool_result", tool_use_id: call.id, content: limit === "step" ? "r".repeat(311163) : "r".repeat(8000) }
    const history: AgMessage[] = [...messages, { role: "assistant", content: reply.content }, { role: "user", content: [result] }]
    const response = await send(history)
    expect(response.status).toBe(200)
    await owner.settled
    const frames = await steps()
    expect(frames.at(-1)!.pid).not.toBe(frames[0]!.pid)
    expect(owner.delivered.map(delivered => delivered.id)).toEqual([call.id])
    expect(runtime.requests[0]?.continuation).toBe("history-replay")
    expect(runtime.hasConsumedTool(call.id)).toBe(true)
    if (limit === "step") expect(reassemble(frames.slice(1).map(frame => frame.prompt), 3, 1)).toEqual(result)
    else expect(unpack(frames.at(-1)!.prompt)).toEqual(history.map(message => ({ ...message, content: blocks(message) })))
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

  it("primes tool schemas and keeps a 108KB system with the latest batch inline", () => {
    const system = pad("SYS108_", 108 * 1024)
    const catalog = [fatTool("lookup", 70 * 1024)]
    const summary = text("COMPACTION " + "s".repeat(120_000))
    const latest: AgMessage[] = [
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "lookup", input: { key: "latest-batch" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "LATEST_BATCH" }] },
    ]
    const prompts = planAgHistory(parseAgRequest({ model, messages: [summary, ...latest], tools: catalog, system, max_tokens: 128 }), [], "", 180_000, 12, 52_000)
    expectBounded(prompts)
    expect(prompts.some(prompt => prompt.includes("Client tool definitions ("))).toBe(true)
    expect(prompts.some(prompt => prompt.includes("Client system instructions, part"))).toBe(false)
    const final = prompts.at(-1)!
    expect(final).toContain(system)
    expect(final).toContain("latest-batch")
    expect(final).toContain("were loaded in the preceding history steps")
    expect(final).not.toContain(catalog[0]!.description)
    expect(prompts.some(prompt => prompt.includes("COMPACTION") && prompt.includes("s".repeat(1000)))).toBe(true)
    expect(JSON.stringify(packedTools(prompts))).toContain(catalog[0]!.description!.slice(0, 1000))
    expect(JSON.stringify(latest)).toBe(JSON.stringify(unpack(final)))
  })

  it("plans a 230KB system and tool envelope for a tiny turn and for compacted history", () => {
    const system = pad("SYS104_", 104 * 1024)
    const catalog = [fatTool("lookup", 122 * 1024)]
    const limits = agHistoryLimits({})
    const tiny = planAgHistory(parseAgRequest({ model, messages: [text("SKIP_TOOLS hi")], tools: catalog, system, max_tokens: 128 }), [], "", limits.stepBytes, limits.maxSteps, limits.stepTokens)
    expectBounded(tiny)
    expect(tiny.at(-1)).toContain("SKIP_TOOLS hi")
    const summary = text("SUMMARY " + "s".repeat(80_000))
    const history = planAgHistory(parseAgRequest({ model, messages: [summary, text("SKIP_TOOLS after")], tools: catalog, system, max_tokens: 65536 }), [], "", limits.stepBytes, limits.maxSteps, limits.stepTokens)
    expectBounded(history)
    expect(history.at(-1)).toContain("SKIP_TOOLS after")
    expect(history.some(prompt => prompt.includes("SUMMARY") && prompt.includes("s".repeat(1000)))).toBe(true)
  })

  it("primes oversized system, then tool schemas, then history", () => {
    const system = pad("SYS200_", 200_000)
    const catalog = [fatTool("lookup", 200_000)]
    const messages = [text("OLD " + "h".repeat(50_000)), text("SKIP_TOOLS NOW")]
    const prompts = planAgHistory(parseAgRequest({ model, messages, tools: catalog, system, max_tokens: 128 }), [], "", 180_000, 12, 52_000)
    expectBounded(prompts)
    const systemAt = prompts.findIndex(prompt => prompt.includes("Client system instructions, part"))
    const toolAt = prompts.findIndex(prompt => prompt.includes("Client tool definitions (") || prompt.includes("Tool 1 ("))
    const historyAt = prompts.findIndex(prompt => prompt.includes("Message 1, block") || prompt.includes("Client messages starting"))
    expect(systemAt).toBeGreaterThanOrEqual(0)
    expect(toolAt).toBeGreaterThan(systemAt)
    expect(historyAt).toBeGreaterThan(toolAt)
    expect(prompts.at(-1)!).toContain("SKIP_TOOLS NOW")
    expect(prompts.at(-1)!).not.toContain("SYS200_")
    expect(joinedMarked(prompts, "Client system instructions, part ")).toBe(system)
    const toolJson = joinedMarked(prompts, "Tool 2 (lookup), part ")
    expect(JSON.parse(toolJson)).toMatchObject({ name: "lookup" })
    expect(prompts.some(prompt => prompt.includes("OLD ") && prompt.includes("h".repeat(1000)))).toBe(true)
  })

  it("fragments dense Unicode system text and one oversized tool schema without splitting surrogate pairs", () => {
    const system = "漢😀".repeat(20_000)
    const prompts = planAgHistory(parseAgRequest({ model, messages: [text("SKIP_TOOLS cjk")], tools, system, max_tokens: 128 }), [], "", 180_000, 12, 52_000)
    expectBounded(prompts)
    expect(prompts.filter(prompt => prompt.includes("Client system instructions, part")).length).toBeGreaterThan(1)
    expect(joinedMarked(prompts, "Client system instructions, part ")).toBe(system)
    const catalog = [fatTool("lookup", 200_000)]
    const oversized = planAgHistory(parseAgRequest({ model, messages: [text("SKIP_TOOLS one")], tools: catalog, system: "small-system", max_tokens: 128 }), [], "", 180_000, 12, 52_000)
    expectBounded(oversized)
    expect(oversized.at(-1)).toContain("small-system")
    expect(oversized.at(-1)).not.toContain(catalog[0]!.description!.slice(0, 1000))
    expect(JSON.parse(joinedMarked(oversized, "Tool 2 (lookup), part ")).description).toBe(catalog[0]!.description)
  })

  it("omits unchanged system and tools on a warm resume of a 28KB delta", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const system = pad("SYSTEM_MARKER_", 108 * 1024)
    const catalog = [fatTool("lookup_a", 20 * 1024), fatTool("lookup_b", 50 * 1024)]
    const { send, steps } = await fixture()
    const firstMessages = [text("SKIP_TOOLS hello")]
    expect((await send(firstMessages, { system, tools: catalog })).status).toBe(200)
    const delta = "D".repeat(28 * 1024)
    const second = await send([...firstMessages, assistant("READY"), text("SKIP_TOOLS " + delta)], { system, tools: catalog })
    expect(second.status).toBe(200)
    const frames = (await steps()).filter(frame => !frame.followup)
    const continuation = frames.at(-1)!
    expect(continuation.pid).toBe(frames[0]!.pid)
    expect(Buffer.byteLength(continuation.prompt)).toBeLessThan(35_000)
    expect(continuation.prompt).not.toContain("SYSTEM_MARKER_")
    expect(continuation.prompt).not.toContain(catalog[0]!.description)
    expect(continuation.prompt).not.toContain(catalog[1]!.description)
    expect(continuation.prompt).toContain("already provided earlier in this conversation")
  })

  it("sends an expanded tool schema on the continuation prompt and omits schemas when a live resume narrows", async () => {
    const system = "SYSTEM_MARKER"
    const catalog = [fatTool("lookup_a", 1024), fatTool("lookup_b", 1024)]
    const forced = parseAgRequest({ model, messages: [text("hello")], tools: catalog, system, max_tokens: 128, tool_choice: { type: "tool", name: "lookup_a" } })
    const delivered = new Map<string, string>()
    for (const tool of [...(parallelAgTool(forced) ? [parallelAgTool(forced)!] : []), ...availableAgTools(forced)]) delivered.set(tool.name, agToolDigest(tool))
    const expanded = parseAgRequest({ model, messages: [text("widen")], tools: catalog, system, max_tokens: 128, tool_choice: { type: "auto" } })
    const widened = renderAgPrompt(expanded, [], { continuation: true, omitSystem: true, omitTools: delivered })
    expect(widened).not.toContain(system)
    expect(widened).not.toContain(catalog[0]!.description)
    expect(widened).toContain(catalog[1]!.description)
    expect(widened).toContain(JSON.stringify(parallelAgTool(expanded)))
    const { send, steps } = await fixture()
    const firstMessages = [text("SKIP_TOOLS hello")]
    expect((await send(firstMessages, { system, tools: catalog })).status).toBe(200)
    const narrowedMessages = [...firstMessages, assistant("READY"), text("CALL_EXCLUDED:lookup_b narrow")]
    const narrowed = await send(narrowedMessages, { system, tools: catalog, tool_choice: { type: "none" } })
    expect(narrowed.status).toBe(200)
    expect(await narrowed.json()).toMatchObject({ content: [{ type: "text", text: "EXCLUDED_REJECTED" }] })
    const nonePrompt = (await steps()).filter(frame => !frame.followup).at(-1)!.prompt
    expect(nonePrompt).not.toContain(catalog[0]!.description)
    expect(nonePrompt).not.toContain(catalog[1]!.description)
    expect(nonePrompt).not.toContain(system)
    const forcedTurn = await send([...narrowedMessages, assistant("EXCLUDED_REJECTED"), text("narrowed-to-a")], { system, tools: catalog, tool_choice: { type: "tool", name: "lookup_a" } })
    expect(forcedTurn.status).toBe(200)
    const forcedBody = await forcedTurn.json() as { content: AgMessage["content"] }
    const forcedCall = (Array.isArray(forcedBody.content) ? forcedBody.content : []).find(block => block.type === "tool_use")
    expect(forcedCall && forcedCall.type === "tool_use" && forcedCall.name).toBe("lookup_a")
    const forcedPrompt = (await steps()).filter(frame => !frame.followup).at(-1)!.prompt
    expect(forcedPrompt).not.toContain(catalog[0]!.description)
    expect(forcedPrompt).not.toContain(catalog[1]!.description)
  })

  it("restores with delivered digests omitted and replays a legacy snapshot that no longer fits one step", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const system = pad("RESTORED_SYSTEM_", 8 * 1024)
    const { send, steps, runtime } = await fixture(undefined, true, 200)
    const messages = [text("SKIP_TOOLS completed")]
    const first = await send(messages, { system })
    expect(first.status).toBe(200)
    const run = [...runtime.runs.values()][0]!
    await run.settled
    const continued = [...messages, assistant("READY"), text("SKIP_TOOLS restored-delta")]
    const second = await send(continued, { system })
    expect(second.status).toBe(200)
    expect(runtime.restored).toBe(1)
    const restoredFrames = (await steps()).filter(frame => frame.prompt.includes("restored-delta"))
    expect(restoredFrames).toHaveLength(1)
    expect(restoredFrames[0]!.prompt).not.toContain("RESTORED_SYSTEM_")
    expect(restoredFrames[0]!.prompt).toContain("already provided earlier in this conversation")
    expect(restoredFrames[0]!.conversationId).toBe("22222222-2222-4222-8222-222222222222")

    const legacySystem = pad("LEGACY_SYSTEM_", 200 * 1024)
    const legacyTools = [fatTool("lookup", 200 * 1024)]
    const legacyHistory = [text("SKIP_TOOLS legacy"), assistant("READY")]
    const workspace = await mkdtemp(join(runtime.nativeSessions!.directory, "conversation-"))
    runtime.nativeSessions!.save(parseAgRequest({ model, tools: legacyTools, system: legacySystem, max_tokens: 128, messages: [...legacyHistory, text("next")] }), legacyHistory, {
      conversationId: "33333333-3333-4333-8333-333333333333", workspace, count: legacyHistory.length,
    })
    const legacy = await send([...legacyHistory, text("SKIP_TOOLS legacy-next")], { system: legacySystem, tools: legacyTools })
    expect(legacy.status).toBe(200)
    expect(runtime.restored).toBe(1)
    expect(existsSync(workspace)).toBe(false)
    const logged = await steps()
    expect(logged.some(frame => frame.prompt.includes("LEGACY_SYSTEM_"))).toBe(true)
    expect(logged.some(frame => frame.prompt.includes("legacy-next"))).toBe(true)
    expect(logged.every(frame => frame.conversationId !== "33333333-3333-4333-8333-333333333333")).toBe(true)
  })

  it("declines an oversized warm delta into chunked replay and keeps the 400 when chunking is off", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const chunked = await fixture()
    expect((await chunked.send([text("SKIP_TOOLS warm")])).status).toBe(200)
    const huge = "SKIP_TOOLS " + "W".repeat(200_000)
    const replayed = await chunked.send([text("SKIP_TOOLS warm"), assistant("READY"), text(huge)])
    expect(replayed.status).toBe(200)
    const frames = await chunked.steps()
    expect(frames.at(-1)!.pid).not.toBe(frames[0]!.pid)
    expect(frames.some(frame => frame.pid !== frames[0]!.pid && frame.prompt.includes("SKIP_TOOLS"))).toBe(true)
    expect(frames.some(frame => frame.pid !== frames[0]!.pid && frame.prompt.startsWith("History loading step."))).toBe(true)

    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "0"
    const single = await fixture()
    expect((await single.send([text("SKIP_TOOLS warm")])).status).toBe(200)
    const rejected = await single.send([text("SKIP_TOOLS warm"), assistant("READY"), text(huge)])
    expect(rejected.status).toBe(400)
    expect(await resultMessage(rejected)).toContain("bytes >")
    expect(await single.steps()).toHaveLength(1)
  })

  it("omits delivered tool schemas on accept and sends a newly exposed tool with the updated parallel schema", async () => {
    const catalog = [fatTool("lookup_a", 2048), fatTool("lookup_b", 2048)]
    const { send, steps } = await fixture()
    const messages = [text("use the tool")]
    const first = await send(messages, { tools: catalog, tool_choice: { type: "tool", name: "lookup_a" } })
    expect(first.status).toBe(200)
    const reply = await first.json() as { content: AgMessage["content"] }
    const call = (Array.isArray(reply.content) ? reply.content : []).find(block => block.type === "tool_use")
    if (!call || call.type !== "tool_use") throw new Error("expected a tool call")
    expect(call.name).toBe("lookup_a")
    const expanded = await send([
      ...messages,
      { role: "assistant", content: reply.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "receipt" }] },
    ], { tools: catalog, tool_choice: { type: "auto" } })
    expect(expanded.status).toBe(200)
    const followup = (await steps()).find(frame => frame.followup)!.prompt
    expect(followup).toContain(catalog[1]!.description)
    expect(followup).toContain("meridian_parallel")
    expect(followup).not.toContain(catalog[0]!.description)

    const again = [text("use the tool again")]
    const broad = await send(again, { tools: catalog })
    const broadReply = await broad.json() as { content: AgMessage["content"] }
    const broadCall = (Array.isArray(broadReply.content) ? broadReply.content : []).find(block => block.type === "tool_use")
    if (!broadCall || broadCall.type !== "tool_use") throw new Error("expected a tool call")
    const narrowed = await send([
      ...again,
      { role: "assistant", content: broadReply.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: broadCall.id, content: "receipt" }] },
    ], { tools: catalog, tool_choice: { type: "none" } })
    expect(narrowed.status).toBe(200)
    const narrowedFollowup = (await steps()).filter(frame => frame.followup).at(-1)!.prompt
    expect(narrowedFollowup).not.toContain(catalog[0]!.description)
    expect(narrowedFollowup).not.toContain(catalog[1]!.description)
  })

  it("does not double-count cumulative output when deciding the next warm turn or tool result", async () => {
    const { send, steps } = await fixture()
    const firstMessages = [text("OCCUPANCY_REPORT:10:340000:15000")]
    const first = await send(firstMessages, { max_tokens: 65536 })
    expect(first.status).toBe(200)
    const second = await send([...firstMessages, assistant("OCCUPANCY_DONE"), text("SKIP_TOOLS still-warm")], { max_tokens: 65536 })
    expect(second.status).toBe(200)
    const frames = await steps()
    expect(frames[1]!.pid).toBe(frames[0]!.pid)

    const loop = await fixture()
    const loopMessages = [text("OCCUPANCY_TOOL:10:340000:15000")]
    const called = await loop.send(loopMessages, { max_tokens: 65536 })
    expect(called.status).toBe(200)
    const calledBody = await called.json() as { content: AgMessage["content"] }
    const tool = (Array.isArray(calledBody.content) ? calledBody.content : []).find(block => block.type === "tool_use")
    if (!tool || tool.type !== "tool_use") throw new Error("expected a tool call")
    const accepted = await loop.send([
      ...loopMessages,
      { role: "assistant", content: calledBody.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: tool.id, content: "done" }] },
    ], { max_tokens: 65536 })
    expect(accepted.status).toBe(200)
  })

  it("keeps tokens written since a lower, equal-input, or input-less usage report", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    process.env.MERIDIAN_AGY_MAX_CONTEXT_TOKENS = "120000"
    for (const marker of ["OCCUPANCY_LOWER", "OCCUPANCY_ZERO_INPUT", "OCCUPANCY_REPORT:1:80000:0"]) {
      const { send, steps } = await fixture()
      const initial = [text("OCCUPANCY_REPORT:1:80000:1000")]
      expect((await send(initial)).status).toBe(200)
      const written = "W".repeat(90_000)
      const second = await send([...initial, assistant("OCCUPANCY_DONE"), text(`${marker} ${written}`)])
      expect(second.status).toBe(200)
      const third = await send([...initial, assistant("OCCUPANCY_DONE"), text(`${marker} ${written}`), assistant("OCCUPANCY_DONE"), text(`${marker} ${"X".repeat(90_000)}`)])
      expect(third.status).toBe(200)
      const frames = (await steps()).filter(frame => !frame.followup)
      expect(frames[1]!.pid).toBe(frames[0]!.pid)
      expect(frames.at(-1)!.pid).not.toBe(frames[0]!.pid)
    }
  })

  it("declines an oversized warm delta with an image into chunked replay while keeping small image deltas warm", async () => {
    process.env.MERIDIAN_AGY_CHUNKED_HISTORY = "1"
    const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII="
    const imageBlock = { type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data: png1x1 } }
    const { send, steps } = await fixture()
    const first = [text("SKIP_TOOLS warm-img")]
    expect((await send(first)).status).toBe(200)

    const smallWithImg: AgMessage = { role: "user", content: [imageBlock, { type: "text", text: "SKIP_TOOLS tiny-img" }] }
    const keptWarm = await send([...first, assistant("READY"), smallWithImg])
    expect(keptWarm.status).toBe(200)
    const afterSmall = (await steps()).filter(frame => !frame.followup)
    expect(afterSmall).toHaveLength(2)
    expect(afterSmall[1]!.pid).toBe(afterSmall[0]!.pid)

    const hugeWithImg: AgMessage = { role: "user", content: [imageBlock, { type: "text", text: "SKIP_TOOLS " + "I".repeat(200_000) }] }
    const replayed = await send([...first, assistant("READY"), smallWithImg, assistant("READY"), hugeWithImg])
    expect(replayed.status).toBe(200)
    const allFrames = (await steps()).filter(frame => !frame.followup)
    expect(allFrames.at(-1)!.pid).not.toBe(afterSmall[0]!.pid)
    expect(allFrames.some(frame => frame.pid === allFrames.at(-1)!.pid && frame.prompt.startsWith("History loading step."))).toBe(true)
  })
})

async function resultMessage(response: Response): Promise<string> {
  return (await response.json() as { error: { message: string } }).error.message
}
