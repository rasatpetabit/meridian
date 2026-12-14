---
id: antigravity-backend
type: module-design
status: active
title: Antigravity backend
parent: architecture
references: [api-contract]
depends-on: [telemetry-ui]
---

## Responsibility

Serve Anthropic Messages, OpenAI Chat Completions and a documented OpenAI
Responses subset through Google's official, signed-in `agy` CLI (preview):
subprocess lifecycle, the loopback MCP tool bridge for client-owned tools,
warm-process reuse and history replay, attachments/media adaptation, bounded
saved-answer and tool-ID recovery, optional private SQLite state, read-only
account/quota probes, provider status, and explicit Pi/OpenCode client setup.

Selected by `backend: "antigravity"` (standalone) or `"combined"` (mounted at
`/antigravity/*` beside Claude, with independent admission, processes, quotas
and shutdown).

Code: `src/proxy/backends/antigravity*.ts`, `providerStatus.ts`, and
`src/proxy/antigravitySetup.ts`. (`backends/chatgpt*.ts` in the same directory
belong to [`chatgpt-backend`](../chatgpt/SPEC.md).)

## Boundary

- Chosen at the public server entrypoint **before** Claude authentication,
  sessions, plugins or background maintenance start; the client-facing
  `AgentAdapter` is not reused as a backend selector.
- **Never imports Claude `session/` or cache modules**; Claude session-cache
  ownership is untouched in combined mode. Account identities and quota
  percentages are never mixed with Claude's.
- Does not import Hono; it adapts standard `Request`/`Response`, and only
  `server.ts` binds the listener. It may use the pure OpenAI translators, `auth`,
  `buildRuntime`, `headerSettings` and shared `telemetry-ui` presentation.
- Generation runs only through the official CLI — no Google API key or model-SDK
  fallback, and private CLI transcripts are never read.
- Client tools execute with the **client's** permissions via
  `MERIDIAN_AGY_ALLOW_TOOL_BRIDGE`; native browser/subagent capabilities need a
  separate explicit operator grant.
- The native attachment viewer accepts only exact paths staged by Meridian.
  The hook checks `read_file` against `Path` and `view_file` against
  `AbsolutePath`. Both viewers are disabled during history priming.
- Client tool results that exceed the inline MCP budget use exact files in the
  active run's private workspace. Text stays text and structured blocks stay a
  JSON array. Meridian publishes the allow-list before returning a file pointer.
  Concurrent file publications are serialized per run and identical results
  share one staged file. The existing attachment byte cap includes spilled
  client result and followup files.
- Client setup writes where the client itself reads: Pi's directory is resolved
  by the shared `piAgentDirectory()` (`PI_CODING_AGENT_DIR` with Pi's own `~`
  expansion), the same as `meridian setup --client pi`.
- Persistence (`statePath`) is opt-in and bounded; Antigravity plugins
  (`antigravityPlugins.ts`) are separate from Claude user plugins.

The full runtime, replay, recovery and persistence contract is in
[`architecture`](../../../ARCHITECTURE.md) → *Antigravity runtime and combined
provider service*; public routes and headers are in
[`api-contract`](../../../.agents/references/api-contract.md); feature status in
`docs/antigravity-support.md`.

## Completed-history recovery

This deliberately relaxes #1074's rule that a changed delivered history/batch
must keep the pending process and return 409. Production Claude Code stream loss
left complete client histories stuck behind that rule. Owner-approved 2026-11-22
(#1561), on the condition that Meridian never re-executes a client tool. A validated complete
history with known completed results is authoritative for the narrow joined
replay below; active or uncertain client actions retain their existing guards.

With native capabilities disabled, a complete validated tool history that changes
one idle pending owner's delivered prefix or batch retires and joins that owner
before cold replay. Model, session and execution controls must still match.
Mixed owners and active HTTP responses remain conflicts. Replay sends the supplied
results as history; it never invokes the old pending client calls.

Exact completed-result continuations interrupted by cancellation or retryable
failure (401, 408, 429, 499 or 5xx) can retry only after the failed process joins
and before another client tool was emitted. Other deterministic failures retain
the consumed-result conflict. Failure to record the recovery fingerprint logs an
error but cannot replace the original response status or Retry-After. Successful
result duplicate guards and response snapshots remain in force; native-capability work is never made replayable this way.

## History identity

History comparison (`antigravityProtocol.ts`) compares roles and blocks
exactly, except that assistant text blocks are compared with leading and
trailing whitespace trimmed. Some clients trim the assistant narration they send back, typically a
trailing newline before a tool call. Compared exactly, that read as a changed
history: with native grants off the warm process was retired and the whole
history replayed cold (`history-replay`); with native grants on the request
returned 409. Whitespace around text the model already produced does not change
what the conversation said, so the process continues. Only the comparison
trims; the history Meridian keeps, renders and replays is unchanged. Inner
whitespace, system text and tool calls stay exact.

With native capability grants off, comparing an already-delivered conversation
prefix for pending tools, warm reuse or native restore also ignores complete,
case-sensitive `<system-reminder>` spans folded into historical user text or
text inside tool results. The client must identify and fold transient context
into an existing message; the proxy does not guess which messages are transient.
Reminder bytes are still rendered on new inputs, in tool replies and in cold
replay. The comparison does not skip messages or blocks, change tool IDs or
arguments, ignore edits to ordinary tool output, or relax request fingerprints
for answer replay, unfinished requests or interrupted retry permits.

Saved native prefixes fall back to the prior assistant-whitespace key and then
the exact key. Durable answers and interrupted retry permits written before
assistant whitespace normalization still support exact lookup. Exact unfinished
request guards are still recognized as uncertain, and using a retry permit clears
both key forms for the request. The original scopes and expiry apply.

## Input and context budgets

Keep the existing byte guard and apply a separate estimated token guard to
submitted inputs. The count endpoint and the guard use a conservative estimate
that accounts for dense Unicode text. Neither supplies the provider tokenizer.
This estimate can reject dense Unicode inputs that fit the former byte-only
guard; the 52,000 step budget is a safety margin, not a measured cutoff.
A separate estimated context budget reserves output space. Admission uses the
greater of estimated submitted input plus observed output, or the latest
reported input (uncached plus cached) plus that step's own output and any
tokens written since that report. Reported input already includes earlier
steps' output, so cumulative output is not added on top of it. Reused processes
take only new messages or results. A user message sent to a reused or restored
conversation describes the JSON as the new input and directs the backend to
use earlier answers and completed tool calls from the same conversation. The
warm admission estimate includes this prompt text. When a continuation would
exceed the budget, retire the cached process and start a bounded fresh replay. Do not partially
resolve an oversized client tool batch.

`gpt-oss-120b-medium` uses a context budget of 120,000 estimated tokens
because agy reports a 131,072-token window. Other model IDs retain the
480,000-token default. An explicit startup override applies across model
IDs.

Cold replay defaults to one bounded input. It retains the latest user request
and intact retained tool pairs, using middle omission and, when necessary,
dropping older completed units. The operator can opt into multi-step history
loading. It preserves chronological order and keeps tool batches logically
complete. Oversized units are sent as lossless serialized block fragments,
identified by message and block indices and part number. The final input keeps the latest unit and latest typed user goal where they fit,
and keeps system instructions and tool definitions inline when that still fits
the step. When it does not, replay primes setup before history: system text
first, then tool schemas (complete JSON objects, or fragments when one schema
exceeds a step), then chronological history. Priming uses the history-loading
prefix so the CLI treats it as setup. The final step names primed setup instead
of repeating it, and offloads tools before system when offloading tools alone is
enough. It explicitly references preceding fragments of the latest unit and any
already-loaded goal text rather than moving their original messages or silently
omitting them. Per-step planning and step-count errors may fall back to
single-input trim, and so does history or a plan that exceeds the total context budget.

A warm or restored continuation omits system instructions and tool schemas whose
digests were already delivered on that conversation. Changed schemas, including
`meridian_parallel` when its enum changes, are sent again. Snapshots store those
digests; a snapshot without them does not omit setup. With chunked replay on, a
warm or restored continuation that still exceeds the input step is retired and
replayed from scratch instead of returning a step-limit error. For a matched
pending tool batch, a step or context budget refusal before any result is
released follows the same joined recovery path, provided native grants are off
and no structured output is requested. The old process sees none of the results;
the replacement reads the validated batch as completed history. Chunked replay
off keeps the existing refusal.

The experimental path denies actions during priming, requires a new indexed
input marker for each step and excludes priming text and usage from the client
answer. Structured output and native capability grants use the single-input
policy. Priming failures do not retry automatically; a normally completed
priming step need not emit a visible acknowledgement.

Client usage on Messages and translated OpenAI routes reports the uncached and
cached input pair from the last step that reported either input field and sums
the response's output across steps. An output-only step does not erase the input
pair; a later uncached input report does replace the previous cache count.
Request telemetry sums usage across all observed steps, including priming;
these totals measure work across the request, not context occupancy.

## Request normalization

Before strict schema validation (`antigravityProtocol.ts`), Anthropic requests
undergo bounded compatibility normalization:
- Mid-conversation and late `role: "system"` messages are rendered in-place as
  `[system]`-tagged `role: "user"` messages, preserving message order,
  top-level `system`, and `contractKey` (so late system steering can warm-reuse
  without replaying old turns). Prompt compaction keeps the latest actual user
  instruction and subsequent tagged steering text intact without protecting whole
  adjacent tool-result messages from compaction. Steering provenance is tracked out-of-band on parsed text blocks; a literal user `[system]` prefix remains ordinary user text. Current instructions and subsequent steering that cannot fit still return 400. Inline placement preserves content order even
  when synthetic `[system]` blocks coalesce into the immediately following `user`
  message to keep `tool_use`/`tool_result` pairing intact.
- Historical `thinking` and `redacted_thinking` blocks are dropped; `assistant`
  messages and historical `user` messages left empty after thinking removal are
  dropped, and a final `user`
  message that is empty after normalization is rejected (400). Trailing system steering may itself form the final user message; coalescing a non-empty system message with an otherwise empty user message is also valid.
- Unknown content blocks (such as `tool_reference`, `server_tool_use`,
  `web_search_tool_result`) are rendered as descriptive text while malformed
  known blocks remain strictly rejected. Each complete description is capped at 20,000 UTF-16 code units plus a truncation marker without splitting a surrogate pair. Unrepresentably deep unknown data returns 400.
- Hosted server tools without `input_schema` (`web_search_*`, `web_fetch_*`,
  `code_execution_*`) with valid ASCII names (1-64 characters) and string descriptions are dropped; descriptions need no additional length bound because they are not forwarded. A valid `tool_choice` targeting only a dropped tool becomes `auto`, retaining `disable_parallel_tool_use`; malformed choices remain rejected. Dropped tools are exposed via the
  `x-meridian-dropped-tools` response header (first 16 names, comma-separated),
  with the number of distinct dropped names in `x-meridian-dropped-tools-count`, and logged once
  per request; client-executed Anthropic tools (`bash_*`, `text_editor_*`,
  `computer_*`, `memory_*`) without `input_schema` and malformed tool
  definitions remain rejected (400).
- Numeric `temperature`, `top_p`, and `top_k` are accepted and ignored (not
  forwarded to `agy`).

## Turn deadlines

`turnTimeoutMs` bounds each model and preprocessing phase independently. Delivering
client tools pauses the phase clock; accepting a complete result batch starts a
new phase with the full allowance. This lets long client-tool loops continue when
each model phase is healthy, even if their combined model time exceeds one budget.
`pendingToolTimeoutMs` independently limits each client wait. `turnMaxDurationMs`
is an absolute per-turn cap including all phases and waits (default two hours),
also passed as the CLI print timeout. It is not reset on tool-result acceptance.
Successful completion clears both clocks; a warm user turn starts fresh clocks.
Timer replacement clears the prior handle first, and the phase deadline is
validated before the absolute cap so invalid phase settings name the right option.

## Client-tool allowance

The live conversation's cumulative client-tool count and MCP request replay
ledger are bounded by `MERIDIAN_AGY_MAX_TOOL_CALLS` (default 256, integer
1–65536, captured at runtime construction). Invalid explicit values fail
construction. Sequential and parallel calls share this allowance; an excessive
batch fails before any call is dispatched, and duplicate MCP request IDs replay
their original result without spending another call. The independent limits of
32 outstanding client calls and 16 calls per parallel batch remain unchanged.
This is Meridian's bridge allowance; native CLI/provider limits are unchanged;
raising it retains more conversation/replay data until that run is retired.
The existing completed-conversation reuse cutoff (128 client calls) is unchanged.
A restored live process starts a fresh counter; this is not a persistent native
conversation lifetime ledger. Model/turn and pending-tool deadlines remain
independent of the allowance.

## Known limitations

- **Platform verification.** Authenticated acceptance exists on macOS arm64
  (agy 1.2.7, Pi 0.72.1, OpenCode V1 1.18.31) and, for the core, Pi-client and
  account-settings gates, on Linux x64 (agy 1.5.5, Pi 1.5.2, 2026-11-12; agy
  1.5.13, Pi 1.3.0, 2026-11-22); the compatibility gate now pins agy 1.5.13, so
  the frozen macOS gates pinning the 1.2.7 binary hash await a 1.5.13 re-run on
  that platform. Windows remains
  unverified.
- **Active-task reattachment** after a restart and **automatic reconciliation of
  uncertain tool outcomes** are unfinished; an unclean restart returns 409 with
  recovery guidance instead.
- **Background jobs are not restart-resumable.**
- **CLI-exposed controls only.** No exact output-token caps, numeric thinking
  budgets (opt-in approximate mapping via `MERIDIAN_AGY_ADAPT_THINKING_BUDGETS=1`
  to the closest discovered Gemini effort variant, preferring `-high` over `-low`
  when `-medium` is absent; without numeric thinking, explicit
  `-low`/`-medium`/`-high`/`-xhigh` suffixes remain authoritative over
  `output_config.effort`, while unsuffixed explicit effort clamping/Gemini slug
  selection remains active and emits `x-meridian-effective-model` /
  `x-meridian-effective-effort` when rewritten), sampling controls (numeric `temperature`/`top_p`/`top_k` are accepted and ignored) or native
  media APIs; documents/speech/video go through local conversion.
- Some provider-specific plugins, hosted-tool/file contracts and client versions
  still need adapters and acceptance tests.
