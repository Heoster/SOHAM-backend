/**
 * SOHAM Agent — planner/executor regression checks (offline).
 * Run: node -r ts-node/register/transpile-only scripts/test-agent.ts
 */
import assert from 'node:assert/strict';
import {
  CAPABILITY_MANIFEST,
  KNOWN_TOOL_NAMES,
  DEFAULT_RUNNERS,
  augmentPlanWithExplicitRequests,
  extractImageRequestSubject,
  normalizePlan,
  planToolCalls,
  executeAgentPlan,
  runSohamAgent,
  isPlannerWorthy,
  type AgentPlan,
} from '../core/soham-agent';
import { EVIDENCE_RULES } from '../core/orchestrator';
import { runToolByName, detectToolIntent, collectResearchSources, type SohamToolResult } from '../tools/agent-tools';

async function main() {
  // ── 1) Manifest integrity ────────────────────────────────────────────────────
  const names = CAPABILITY_MANIFEST.map(c => c.name);
  assert.equal(new Set(names).size, names.length, 'manifest tool names must be unique');
  for (const name of KNOWN_TOOL_NAMES) {
    assert.equal(typeof DEFAULT_RUNNERS[name], 'function', `missing runner for ${name}`);
  }
  for (const name of Object.keys(DEFAULT_RUNNERS)) {
    assert.ok(KNOWN_TOOL_NAMES.has(name as any), `runner exists for unknown tool ${name}`);
  }
  console.log(`manifest ok — ${names.length} tools, all dispatchable`);

  // ── 2) normalizePlan: fences stripped, unknown tools dropped, dedupe, cap ────
  const messy = normalizePlan({
    tools: [
      { tool: 'web_search', args: { query: 'latest ipl score' }, why: 'live match' },
      { tool: 'not_a_tool', args: { query: 'x' } },
      { tool: 'weather', args: { query: 'weather in delhi' } },   // unknown name → dropped
      { tool: 'WEATHER_SEARCH', args: { query: 'weather in delhi' } }, // case mismatch → dropped
      { tool: 'web_search', args: { query: 'latest ipl score' } },  // duplicate → dropped
      { tool: 'play_video', args: 'despacito' },                   // bare string args → ok
      { tool: 'joke', args: {} },                                   // no query → dropped
    ] as any,
    memory_extract: false,
  } as any);
  assert.ok(messy);
  assert.deepEqual(messy!.tools.map(t => t.tool), ['web_search', 'play_video']);
  assert.equal(messy!.memoryExtract, false);
  console.log('normalizePlan ok — unknown dropped, deduped, flags parsed');

  // Over-long plan (7 steps) → first 6 kept, no throw
  const longPlan = normalizePlan({
    tools: Array.from({ length: 7 }, (_, i) => ({ tool: 'joke', args: { query: `topic ${i}` } })),
  } as any);
  assert.equal(longPlan!.tools.length, 6);
  console.log('normalizePlan ok — 7-step plan truncated to 6');

  // ── 3) Planner: model JSON (fenced, with prose) → plan ──────────────────────
  const fenced = await planToolCalls('latest ipl score and weather in Delhi', [], {
    generateText: async () => 'Sure! Here is my plan:\n```json\n{"tools":[{"tool":"sports_search","args":{"query":"IPL latest score"}},{"tool":"weather_search","args":{"query":"weather in Delhi"}}],"memory_extract":true}\n```',
  });
  assert.deepEqual(fenced!.tools.map(t => t.tool), ['sports_search', 'weather_search']);
  assert.equal(fenced!.memoryExtract, true);
  console.log('planner ok — fenced JSON with prose parsed');

  // Garbage / empty / throwing generator → null (caller falls back)
  assert.equal(await planToolCalls('who won the 2024 world cup final', [], { generateText: async () => 'not json at all' }), null);
  assert.equal(await planToolCalls('who won the 2024 world cup final', [], { generateText: async () => '' }), null);
  assert.equal(await planToolCalls('who won the 2024 world cup final', [], { generateText: async () => { throw new Error('no models'); } }), null);
  console.log('planner ok — garbage/failure → null fallback');

  // Greeting with zero-tool plan → empty results, still model-planned.
  // NOTE: 'hey soham, good morning' still reaches the planner (it has a name) —
  // the worthiness gate only swallows pure pleasantries.
  const chitchat = await planToolCalls('hmm what is the meaning of life and existence', [], {
    generateText: async () => '{"tools":[],"memory_extract":false}',
  });
  assert.deepEqual(chitchat!.tools, []);
  assert.equal(chitchat!.memoryExtract, false);
  console.log('planner ok — empty plan honoured');

  // ── 3b) Planner-worthiness gate (no model call at all) ─────────────────────
  let plannerCalled = false;
  const countingDeps = { generateText: async () => { plannerCalled = true; return '{"tools":[],"memory_extract":false}'; } };
  for (const trivial of ['hi', 'hey!', 'HELLO.', 'hello there', 'good morning', 'good morning how are you', 'thanks so much', 'ok', 'bye', 'see you later', 'how are you doing today', '👋']) {
    const skipped = await planToolCalls(trivial, [], countingDeps);
    assert.deepEqual(skipped, { tools: [], memoryExtract: false }, `expected zero plan for ${JSON.stringify(trivial)}`);
    assert.equal(plannerCalled, false, `planner model must not be called for ${JSON.stringify(trivial)}`);
  }
  assert.equal(isPlannerWorthy('what is the weather in delhi'), true);
  assert.equal(isPlannerWorthy('play despacito'), true);
  assert.equal(isPlannerWorthy('thanks, draw me a cat'), true);
  assert.equal(isPlannerWorthy('check https://example.com please'), true);
  assert.equal(isPlannerWorthy('who scored in the 80s'), true);
  assert.equal(isPlannerWorthy('draw me a cat'), true);
  plannerCalled = false;
  const worthy = await planToolCalls('hey, who won the ipl last night', [], countingDeps);
  assert.equal(plannerCalled, true, 'planner must run for real questions');
  assert.deepEqual(worthy, { tools: [], memoryExtract: false });
  console.log('planner ok — worthiness gate skips pure pleasantries, runs for real requests');

  // ── 4) Executor: parallel, timeouts, failures isolated, output capped ────────
  const runners = {
    web_search: async () => ({ tool: 'web_search', query: 'q', ok: true, output: 'x'.repeat(5000) }) as SohamToolResult,
    joke: async () => { throw new Error('boom'); },
    weather_search: async () => new Promise<SohamToolResult>(() => {}), // never resolves
  };
  const executed = await executeAgentPlan(
    { tools: [
      { tool: 'web_search', query: 'q' },
      { tool: 'joke', query: 'q' },
      { tool: 'weather_search', query: 'q' },
    ], memoryExtract: true },
    { history: [] },
    { runners: runners as any, timeoutMs: 100 },
  );
  assert.equal(executed.length, 3);
  assert.equal(executed[0].ok, true);
  assert.ok(executed[0].output.length <= 2200, 'output must be capped at 2200 chars');
  assert.equal(executed[1].ok, false);
  assert.match(executed[1].output, /boom/);
  assert.equal(executed[2].ok, false);
  assert.match(executed[2].output, /timed out/);
  console.log('executor ok — isolation, timeout, output cap');

  // ── 5) runSohamAgent: model plan end-to-end (stubbed model + stubbed runner) ─
  const run = await runSohamAgent('play despacito', [], {
    deps: { generateText: async () => '{"tools":[{"tool":"play_video","args":{"query":"despacito"}}]}' },
    runners: {
      play_video: async (q: string) => ({ tool: 'play_video', query: q, ok: true, output: `ANTIJALII resolved: ${q}` }),
    },
  });
  assert.equal(run.plannedBy, 'model');
  assert.deepEqual(run.plannedTools, ['play_video']);
  assert.equal(run.results[0].output.includes('despacito'), true);
  console.log('runSohamAgent ok — model-planned path');

  // Planner failure → legacy regex fallback. Stub fetch to reject instantly —
  // without keys every provider would otherwise block on connection timeouts.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error('offline test'); }) as typeof fetch;
  try {
    const fallback = await runSohamAgent('xyzzy quux blorp nonsense', [], {
      deps: { generateText: async () => { throw new Error('no models configured'); } },
    });
    assert.equal(fallback.plannedBy, 'fallback');
    // gibberish matches no regex tool — empty result set, crucially no crash/hang offline
    assert.equal(fallback.results.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
  console.log('runSohamAgent ok — regex fallback when the planner fails (no crash, no hang)');

  // Zero-tool model plan → no tools, plannedBy model
  const none = await runSohamAgent('hello there', [], {
    deps: { generateText: async () => '{"tools":[],"memory_extract":false}' },
  });
  assert.equal(none.plannedBy, 'model');
  assert.equal(none.results.length, 0);
  assert.equal(none.memoryExtract, false);
  console.log('runSohamAgent ok — zero-tool plan honoured');

  // ── 5b) Regex fallback: explicit URLs route to web_read (still works with the agent disabled) ──
  assert.equal(detectToolIntent('can you read https://example.com/article for me')?.tool, 'web_read');
  assert.equal(detectToolIntent('summarize this page https://github.com/Heoster/SOHAM-backend')?.tool, 'web_read');
  assert.equal(detectToolIntent('here is the link: https://example.com/x please take a look')?.tool, 'web_read');
  assert.equal(detectToolIntent('play https://www.youtube.com/watch?v=abc123')?.tool, 'play_video', 'play intent keeps the URL path');
  assert.equal(detectToolIntent('tell me a joke')?.tool, 'joke');
  // Normal questions / coding prompts must NOT trigger web_search unnecessarily
  assert.equal(detectToolIntent('what is a closure in javascript?'), null);
  assert.equal(detectToolIntent('who was Alan Turing?'), null);
  assert.equal(detectToolIntent('help me fix my current React hook'), null);
  assert.equal(detectToolIntent('write a sorting algorithm today'), null);
  // Real live/search queries still trigger web_search
  assert.equal(detectToolIntent('who is the current vice president of India')?.tool, 'web_search');
  assert.equal(detectToolIntent('search for rust async traits')?.tool, 'web_search');
  console.log('regex fallback ok — explicit URLs route to web_read (rollback path covered)');

  // ── 5c) collectResearchSources: dedupe, http(s)-only, tool tag, cap ─────────
  const collected = collectResearchSources([
    { tool: 'web_search', query: 'q', ok: true, output: 'x', sources: [
      { title: 'A', url: 'https://a.com/1' },
      { title: 'B', url: 'https://b.com/2' },
      { title: 'A again', url: 'https://a.com/1' },     // duplicate → dropped
      { title: 'bad', url: 'ftp://nope.com/3' },         // non-http → dropped
    ] },
    { tool: 'web_read', query: 'https://a.com/1', ok: true, output: 'y', sources: [
      { title: 'A from read', url: 'https://a.com/1' }, // same URL across tools → dropped
      { title: '', url: 'https://c.com/3' },             // empty title → falls back to URL
    ] },
    { tool: 'wikipedia', query: 'q', ok: true, output: 'z' }, // no sources → contributes nothing
    null,                                                    // tolerates junk entries
  ] as any);
  assert.deepEqual(collected.map(s => s.url), ['https://a.com/1', 'https://b.com/2', 'https://c.com/3']);
  assert.deepEqual(collected.map(s => s.tool), ['web_search', 'web_search', 'web_read']);
  assert.equal(collected[2].title, 'https://c.com/3', 'empty title falls back to the URL');
  assert.equal(collectResearchSources([], 12).length, 0);
  const bigList = collectResearchSources(
    Array.from({ length: 30 }, (_, i) => ({ tool: 'web_search', query: 'q', ok: true, output: '', sources: [{ title: `T${i}`, url: `https://example.com/${i}` }] })) as any,
  );
  assert.equal(bigList.length, 12, 'cap enforced');
  console.log('sources ok — dedupe, scheme filter, tool tag, title fallback, cap');

  // ── 6) runToolByName never throws, even for junk ─────────────────────────────
  const junk = await runToolByName('web_read' as any, '', []);
  assert.equal(junk.ok, false);
  console.log('runToolByName ok — structured failure, no throw');

  // ── 7) Plan completion: an explicit image request cannot be dropped ──────────
  // Exported chat cf9d21f9: the model planned only play_video for a message that
  // also asked for an image; no picture was generated and the synthesis model
  // invented a quickchart.io image URL instead.
  const MULTI_PART =
    "Play 'imagine dragon' while I imagine a new React hook and generate an image of " +
    "what that hook's state tree looks like. and write heoster 100 times";

  assert.equal(
    extractImageRequestSubject(MULTI_PART),
    "image of what that hook's state tree looks like",
    'the image subject is extracted before the next instruction',
  );
  assert.equal(extractImageRequestSubject('draw me a poster for a jazz night'), 'poster for a jazz night');
  assert.equal(extractImageRequestSubject('generate an image of a dragon and a castle'), 'image of a dragon and a castle');
  assert.equal(
    extractImageRequestSubject('how do I generate an image in python with the openai api'),
    null,
    'a question about image generation is not a request to render one',
  );
  assert.equal(extractImageRequestSubject('write python code to generate an image of a cat'), null);
  assert.equal(extractImageRequestSubject('what is the capital of France'), null);

  const imageDropped = await planToolCalls(MULTI_PART, [], {
    generateText: async () => `{"tools":[{"tool":"play_video","args":{"query":${JSON.stringify(MULTI_PART)}}}],"memory_extract":true}`,
  });
  assert.deepEqual(imageDropped!.tools.map(t => t.tool), ['play_video', 'image_generate']);
  assert.equal(imageDropped!.tools[1].query, "image of what that hook's state tree looks like");
  console.log('plan completion ok — a dropped image request is restored');

  // A plan that already carries the media step is left alone (no duplicates, no
  // chart→image downgrade).
  const alreadyImage: AgentPlan = { tools: [{ tool: 'image_generate', query: 'a cat' }], memoryExtract: false };
  assert.deepEqual(augmentPlanWithExplicitRequests(alreadyImage, 'draw a cat picture'), alreadyImage);
  const chartPlan: AgentPlan = { tools: [{ tool: 'chart', query: 'sales by month' }], memoryExtract: false };
  assert.deepEqual(augmentPlanWithExplicitRequests(chartPlan, 'generate an image of the chart'), chartPlan);
  const untouched: AgentPlan = { tools: [{ tool: 'web_search', query: 'ipl score' }], memoryExtract: true };
  assert.deepEqual(augmentPlanWithExplicitRequests(untouched, 'latest ipl score'), untouched);
  // An empty plan stays empty: completing it would turn a compound
  // image+text request into a terminal image-only reply.
  const emptyPlan: AgentPlan = { tools: [], memoryExtract: true };
  assert.deepEqual(
    augmentPlanWithExplicitRequests(emptyPlan, 'generate an image of a cat and write a poem'),
    emptyPlan,
  );

  // Over-cap plans keep the image step: it is the request the user notices.
  const fullPlan: AgentPlan = {
    tools: Array.from({ length: 6 }, (_, i) => ({ tool: 'joke' as const, query: `topic ${i}` })),
    memoryExtract: true,
  };
  const capped = augmentPlanWithExplicitRequests(fullPlan, 'generate an image of a lighthouse');
  assert.equal(capped.tools.length, 6);
  assert.equal(capped.tools[5].tool, 'image_generate');
  console.log('plan completion ok — cap respected, image step kept, no duplicates');

  // ── 8) Media grounding rules are actually in the prompt ──────────────────────
  // The exported reply said "Playing …" after a failed play and rendered a made-up
  // image URL. The synthesis prompt must forbid both.
  assert.match(EVIDENCE_RULES, /Never invent media/);
  assert.match(EVIDENCE_RULES, /playback did NOT start/);
  const { buildSohamPromptContext } = await import('../core/orchestrator');
  const ctxv = await buildSohamPromptContext({
    message: 'hi',
    history: [],
    agentPlan: { tools: [], memoryExtract: false },
  });
  assert.match(ctxv.prompt, /Never invent media/, 'context prompt must carry the media grounding rule');
  assert.match(ctxv.prompt, /playback did NOT start/);
  console.log('grounding ok — no invented media, no claimed playback');

  console.log('agent checks passed ✔');
}

main().catch(err => { console.error(err); process.exit(1); });
