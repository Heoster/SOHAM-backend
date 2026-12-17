# SOHAM Agent Loop — how a user request becomes a perfect answer

SOHAM is a **Self-Organising Hyper-Adaptive Machine**: a request does not
blindly hit one model prompt. A planner model first decides *what the request
needs*, a deterministic executor runs it, and the synthesis model answers from
grounded output.

```
user message (+ last 4 turns)
        │
        ▼
┌───────────────────┐   fences/prose → JSON → zod → known tools only
│ 1. PLAN            │   ≤6 tools · deduped · 3.5s cap · failure ⇒ regex fallback
│ core/soham-agent.ts│
└───────────────────┘
        │
        ▼            code, not a model: "may this be answered from memory?"—
┌───────────────────┐   adds the lookup a plan (or a planner failure) omitted
│ 2. GROUND          │   core/evidence-policy.ts · never touches artifacts
│ withEvidencePolicy │
└───────────────────┘
        │
        ▼            (image_generate → image pipeline; chart → chart pipeline —
┌───────────────────┐   short-circuit in chat-stream / chat-impl)
│ 3. EXECUTE         │   parallel · per-tool 30s cap · allSettled
│ runToolByName()    │   output capped 2,200 chars · failures are ok:false results
└───────────────────┘
        │
        ▼
┌───────────────────┐
│ 4. SYNTHESIZE      │   streamed generation over: grounded tool context +
│ existing chat path │   RAG (docs, memories, profile) + live data + history
└───────────────────┘
        │
        ▼            a drawn chart must arrive with its numbers —
┌───────────────────┐   otherwise the table is appended from the tool result
│ 5. COMPLETE        │   core/answer-completion.ts
└───────────────────┘
```

## web_read deep dive

See `docs/WEB_READ.md` — the page-reading primitive (Jina→Firecrawl), its
end-to-end flow, failure contract, tuning knobs and observability.

## Planner-worthiness gate

Routes (and the planner itself) ask *"is this message worth a planner round
at all?"* before spending a model call: pure pleasantries/acknowledgements
("hi", "good morning how are you", "thanks so much", "ok", "👋") skip the
model entirely and receive the correct verdict for free — zero tools,
`memory_extract:false`. Anything containing a URL, a digit, or any
non-pleasantry word goes to the planner. See `isPlannerWorthy()` in
`core/soham-agent.ts`; regression-checked in `scripts/test-agent.ts`.

## Why a planner instead of the regex detector?

The old path (`detectToolIntent`) was one regex → one tool → answer. It could
not: pick Wikipedia **and** the web, read a pasted URL, decide a request needs
no tools at all, or handle several needs in one message. The planner chooses
from the same tool registry the regex path uses (`runToolByName`), so both
paths share every implementation.

## Available tools (manifest in `core/soham-agent.ts`)

| group | tools |
|---|---|
| live web | `web_search` (reads top 3 pages — Jina primary, Firecrawl fallback), `web_read` (one URL), `wikipedia`, `news_search` |
| live data | `weather_search`, `sports_search`, `finance_search` |
| skills | `fact_check`, `dictionary`, `translate`, `sentiment`, `grammar`, `quiz`, `recipe`, `joke`, `summarize` |
| media | `play_video` (resolves "them"/"it" from the conversation), `image_generate` (short-circuit), `chart` (deterministic SVG + markdown table) |

Every tool the planner can emit exists in the executor — `test-agent.ts`
asserts manifest ↔ runner parity forever.

## Failure & rollback contract

- Planner timeout / garbage / no models ⇒ **legacy regex tool path** (pre-agent
  behavior, bit-for-bit). Logged as `plannedBy: 'fallback'`.
- `SOHAM_AGENT_DISABLED=1` ⇒ model planner bypassed everywhere (routes skip the planning call too) and the legacy regex tool path runs — ops kill-switch.
- Any single tool failure ⇒ that tool returns `ok:false`; the model still
  answers (it is told the data lookup failed — it will say so, not invent).
- `memory_extract:false` from the planner skips long-term memory extraction
  for greetings/chit-chat; everything else extracts as before.
- A planner failure ⇒ regex fallback ⇒ **the evidence policy still runs**, so a
  dead planner never means an unsourced factual answer (see below).
- `SOHAM_EVIDENCE_POLICY_DISABLED=1` ⇒ the policy is bypassed (plans and
  fallbacks behave exactly as before); independent of the agent kill-switch.

## Extending

1. Add the implementation (or reuse) in `tools/…`,
2. case it in `runToolByName` (`tools/agent-tools.ts`),
3. add one line to `CAPABILITY_MANIFEST` (`core/soham-agent.ts`),
4. `scripts/test-agent.ts` keeps manifest ↔ executor in sync automatically.

## SSE events (chat-stream)

`status` → `token`* (+ `image`? `play`? `sources`? `news`?) → `tools`? → `done` | `error`.

- **`sources`** (new) — `{ type:'sources', sources:[{title,url,tool}] }`:
  research URLs from every tool result, deduped by URL, http(s)-only,
  tool-tagged, capped at 12. Emitted once, after context settles, before
  tokens. UI contract: `docs/UI_CHANGES_REQUIRED.md` §A.1/§B.6.
- **`news`** — `{ type:'news', news:{ query, fetchedAt, items:[{title,url,publisher,publishedAt}] } }`:
  the headline cards for a news answer, from `core/news-digest.ts`. Built from
  the structured articles `news_search` already ranks (dated, publisher from the
  host, deduped by URL, capped at 6, http(s) only); a turn with no dated
  headlines emits no event rather than an empty panel. Its own event, not folded
  into `sources`, so the client can render cards where links are not enough.
  The JSON route carries the same object as `news`. UI side:
  `ui/src/lib/chat-news.ts` + `ui/docs/CHAT_WIDGETS.md`.
- **`done`** now also carries `agentTools` (string[]) and `agentPlannedBy`
  (`model`|`fallback`).
- The JSON route returns flattened `sources` + `agentPlannedBy` + `agentTools`
  top-level.

## Observability

`SohamContextResult` carries `agentPlannedBy` (`model` | `fallback`),
`agentTools` (chosen tools) and `agentMemoryExtract`. Chat logs
`[Agent] …` on planner failure; SSE `status` shows the tools in use; tool
outputs injected into the prompt carry verified-real markers where relevant
(play URLs, read pages).

## Where the plan is used before context

Both chat routes call `planToolCalls()` **once**, then:

1. `image_generate` in a **single-purpose** plan ⇒ image pipeline with the
   planner's prompt (terminal response),
2. `chart` in a **single-purpose** plan ⇒ deterministic chart pipeline
   (terminal response),
3. otherwise ⇒ `buildSohamPromptContext({ …, agentPlan })` executes the whole
   plan in parallel (no second planner call),
4. a chart or image that was part of a **mixed** plan runs inline via the
   agent — the SVG is emitted through the `image` SSE event after context
   settles (and `imageUrl`/`imageProvider` in the JSON route) while the other
   tools' results feed synthesis. Nothing in the plan is silently dropped.

## Deterministic plan completion (media requests can't be dropped)

The plan is written by a model, and a model will drop part of a multi-part
message. Exported chat `cf9d21f9-…` asked for three things — *play “imagine
dragon”, imagine a React hook, generate an image of its state tree, write
heoster 100 times* — and the plan came back with `play_video` only. No image
was rendered; the synthesis model patched the hole with an invented
`quickchart.io` markdown image, which the UI renders like a real result.

So after `normalizePlan()` the planner applies
**`augmentPlanWithExplicitRequests()`** (`core/soham-agent.ts`):

- applies to plans that already carry at least one step — an empty plan stays
  empty, because a plan whose every step is `image_generate` short-circuits
  into a terminal image-only reply and would drop the text half of
  "generate an image of a cat and write a poem";
- if the message *instructs* a picture (`generate/draw/make … an image`, or
  `<image noun> of …`) and the plan carries neither `image_generate` nor
  `chart`, an `image_generate` step is appended with the extracted subject
  (`image of what that hook's state tree looks like` — a following instruction
  like `and write heoster 100 times` is cut off);
- a plan already carrying `image_generate`/`chart` is untouched — no
  duplicates, no chart→image downgrade;
- at the 6-tool cap the image step still wins over the last planned step,
  because it is the one the user notices missing;
- questions *about* image generation (`how do I generate an image in Python`,
  `write python code to generate an image of a cat`) are left alone — a
  rendered picture there is noise plus a wasted free-tier call.

Routes need no change: both chat routes call `planToolCalls()` once, so the
completed plan flows into the single-purpose short-circuit or the mixed-plan
inline image event automatically.

The planner prompt also states the two rules models get wrong: `play_video`'s
`args.query` is only the thing to play (never the whole message — the tool
normalizes anyway, see `docs/YOUTUBE_PLAY_TOOL.md`), and every part of a
multi-part message needs its own step.

## Tool use is not left to the model (evidence policy)

Choosing tools is model work. Deciding *"may I answer this from memory?"* is
not — a model asked that question answers **yes** about its own training data,
and it cannot see its own cutoff. Two exported turns made the cost concrete:

| turn | what happened |
|---|---|
| `is meerut a metro city` | no tools, no sources, 1.27 s, `groq-qwen3.8-27b`. A classification that is reclassified without an announcement, answered from recall. |
| `Compare the population of the 5 largest Indian cities in a table and draw a chart` | `agentTools:["web_search","chart"]`, SVG + 4 sources emitted — reply was the string `Population of India's Largest Cities`. |

The second one is fixed at the tail of the pipeline (see *Answer completion*).
The first is fixed at the head, by **`core/evidence-policy.ts`**:
`assessEvidenceNeed(message)` classifies the *message* with code and
`withEvidencePolicy(plan, message)` completes the plan before execution.

| reason | example | tool |
|---|---|---|
| `time-sensitive` | `latest`, `today`, `as of`, a year ≥ 2024, weather, scores, prices, news, current office holders | the matching live tool, else `web_search` |
| `ranking-or-comparison` | `compare`, `vs`, `top 10`, `largest … cities` | `web_search` |
| `world-quantity` | population, GDP, districts, subscribers, `how many people…` | `web_search` |
| `administrative-status` | `is X a metro city / a district / legal / recognised` | `web_search` |
| `claim-verification` | `is it true…`, `fact-check`, `verify`, `debunk` | `fact_check` |

Deliberately **not** triggered — a policy that searches everything is as
useless as one that searches nothing (quota, latency, snippets that bury the
answer): greetings, arithmetic, code/debugging, explanations, creative
writing, translation/summarising of pasted material, advice lists
(`top 3 ways to…`), questions about SOHAM itself, and any message that is
already pasted content to operate on. `NO_EVIDENCE_PATTERNS` in
`core/evidence-policy.ts` is the full list; the corpus is pinned in
`scripts/test-grounding.ts` (13 must-search, 19 must-not).

Contract:

- **Adds, never removes** — a plan that already carries an evidence tool
  (`web_search`, `web_read`, `wikipedia`, `news_search`, `weather_search`,
  `sports_search`, `finance_search`, `fact_check`) is untouched, so the
  planner's better query (it has the conversation) always wins.
- **Artifacts are exempt** — a plan whose every step is `chart`,
  `image_generate` or `play_video` runs its deterministic short-circuit. Turning
  those into research would silently replace a chart with a paragraph.
- **Cap-safe** — evidence goes first, artifacts last; the 6-tool cap is spent on
  the middle. An artifact is never trimmed to make room.
- **Runs on both plan paths** — after a model plan *and* on the regex-fallback
  path when the fallback found nothing. This matters because most of the free
  provider pool cannot emit native tool calls: the model-planner is the only
  route to tools, so it must not also be a single point of failure.
- Observable: `AgentRunResult.evidenceAdded` / `evidenceReasons`, log line
  `[Agent] Evidence policy added a lookup the plan omitted`. The tools appear in
  `agentTools` exactly like planner-chosen ones.

The planner prompt states the same rule (`PLANNER_SYSTEM`) so healthy models
usually choose the lookup themselves — the policy is the floor, not the
ceiling.

## Answer completion (a chart ships with its numbers)

`flows/chart.ts` returns `{title, tableMarkdown, imageDataUri, note}`. A
chart-only plan streams title + table + SVG deterministically. In a **mixed**
plan the SVG rides the `image` event while the text is synthesized — and the
model sees the SVG only as an event, not as content. That is where the
`Population of India's Largest Cities`-and-nothing-else reply came from.

**`core/answer-completion.ts`** closes it: after the answer is final,
`completeAnswerWithChart(text, toolsUsed)` checks for a chart artifact and for a
markdown table in the reply (`hasMarkdownTable` requires a header line *and* a
`|---|` delimiter row — a shell pipeline or a lone `|` is not a table). If the
reply has no table and does not already quote the plotted values, the table is
appended verbatim from the tool result (title only if the reply didn't name it,
plus the chart's note). The suffix is streamed as one `token` event so the
client and the persisted message stay identical; the JSON route applies the same
function.

Untouched when there is no chart, when a table is already present, and when the
model listed the numbers in prose. `EVIDENCE_RULES` additionally tells the model
that the numbers belong in the reply, so the append is the safety net, not the
plan.

Regression: `npm run test:grounding` (policy corpus, plan completion, cap
behaviour, answer completion, prompt promise) — wired into `server.yml`.

## Grounding rules the prompt always carries

`EVIDENCE_RULES` (`core/orchestrator.ts`) is the first context block of every
grounded answer and is exported so tests can assert it. Beyond the evidence
rules for live data it now says:

- **Never invent media** — no image markdown or picture/video URLs that no tool
  returned; if an image was requested but could not be rendered, say so.
- **A failed `play_video` means playback did NOT start** — say that plainly and
  offer the search link; never write “Playing …” or name a video that was not
  resolved.
- **A drawn chart's numbers belong in the reply** as a markdown table — a chart
  without its table is an unsupported picture.

Regression: `npm run test:agent` (plan completion + rule presence) and
`npm run test:grounding` (table rule presence).
