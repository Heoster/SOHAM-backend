/**
 * Grounding suite — the evidence policy and answer completion.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Two exported turns motivate every assertion here:
 *
 *   "is meerut a metro city"
 *     → no tools, no sources, 1.2 s, pure model recall (groq-qwen3.8-27b)
 *     → the classification could have changed last month; nothing checked it.
 *
 *   "Compare the population of the 5 largest Indian cities in a table and draw
 *    a chart of it"
 *     → agentTools ["web_search","chart"], SVG emitted, 4 sources attached,
 *       content: "Population of India's Largest Cities" — no table at all.
 *
 * Run: npm run test:grounding
 */

import assert from 'node:assert/strict';
import {
  assessEvidenceNeed,
  applyEvidencePolicy,
  isEvidencePolicyDisabled,
} from '../core/evidence-policy';
import {
  completeAnswerWithChart,
  chartCompletionSuffix,
  findChartArtifact,
  hasMarkdownTable,
} from '../core/answer-completion';
import { EVIDENCE_RULES } from '../core/orchestrator';
import { runSohamAgent } from '../core/soham-agent';

/*
 * One async main keeps ordering honest: the end-to-end block awaits the agent,
 * so a later assertion can never print "ALL PASS" while it is still running.
 */
async function main(): Promise<void> {
  const pass = (msg: string) => console.log(`  ok  ${msg}`);

  // ─── 1) The decision: which messages must be sourced ─────────────────────────

  const MUST_SEARCH: Array<[string, string]> = [
    ['is meerut a metro city', 'web_search'],
    ['Is Meerut a metropolitan city?', 'web_search'],
    ['Compare the population of the 5 largest Indian cities in a table and draw a chart', 'web_search'],
    ['top 10 largest cities in india by population', 'web_search'],
    ['what is the gdp of japan in 2025', 'web_search'],
    ['is euthanasia legal in india', 'web_search'],
    ['how many districts are in uttar pradesh', 'web_search'],
    ['who is the prime minister of india', 'web_search'],
    ['is it true that honey never spoils', 'fact_check'],
    ['who won the last ipl final', 'sports_search'],
    ['what is the weather in mumbai tomorrow', 'weather_search'],
    ['bitcoin price today', 'finance_search'],
    ['latest news on the rbi repo rate', 'news_search'],
  ];

  for (const [message, tool] of MUST_SEARCH) {
    const assessment = assessEvidenceNeed(message);
    assert.equal(assessment.required, true, `must require evidence: ${message}`);
    assert.equal(assessment.steps.length, 1, `exactly one lookup: ${message}`);
    assert.equal(assessment.steps[0].tool, tool, `wrong tool for: ${message}`);
    assert.ok(assessment.reasons.length > 0, `a reason must be recorded: ${message}`);
  }
  pass(`${MUST_SEARCH.length} research-shaped messages require a lookup`);

  /*
   * The other half of the contract: a policy that searches everything is as
   * useless as one that searches nothing — it burns quota, adds latency to every
   * turn, and buries the answer under snippets it did not need.
   */
  const MUST_NOT_SEARCH = [
    'hi',
    'thanks!',
    'good morning',
    'ok cool',
    'what is 17 * 43',
    'write a poem about the monsoon',
    'explain how gradient descent works',
    'what is the difference between tcp and udp',
    'fix this regex: ^(a+)+$',
    'summarize this: the quick brown fox jumps over the lazy dog',
    'give me the top 3 ways to learn guitar',
    'translate hello to hindi',
    'is python faster than javascript',
    'help me fix my current React hook',
    'how to make pasta',
    'who made you',
    'what can you do',
    'draw a chart of my expenses',
    'play believer by imagine dragons',
  ];

  for (const message of MUST_NOT_SEARCH) {
    const assessment = assessEvidenceNeed(message);
    assert.equal(assessment.required, false, `must NOT require evidence: ${message}`);
    assert.equal(assessment.steps.length, 0, `no lookup queued: ${message}`);
  }
  pass(`${MUST_NOT_SEARCH.length} ordinary messages stay model-only`);

  // ─── 2) The policy: completing a plan without breaking it ────────────────────

  const meerut = assessEvidenceNeed('is meerut a metro city');

  // The exact failure: the model planned nothing at all.
  const emptyPlan = { tools: [] as Array<{ tool: any; query: string; why?: string }>, memoryExtract: false };
  const rescued = applyEvidencePolicy(emptyPlan, meerut);
  assert.equal(rescued.added.length, 1);
  assert.equal(rescued.plan.tools.length, 1);
  assert.equal(rescued.plan.tools[0].tool, 'web_search');
  assert.equal(rescued.plan.tools[0].why?.startsWith('evidence-policy'), true);
  assert.equal(rescued.plan.memoryExtract, false, 'the policy must not change memory extraction');
  assert.equal(emptyPlan.tools.length, 0, 'the input plan must not be mutated');
  pass('empty model plan is completed with the lookup it was missing');

  // Already sourced → nothing added, the model's own query wins.
  const sourced = {
    tools: [{ tool: 'web_search' as const, query: 'meerut metropolitan city status 2025' }],
    memoryExtract: true,
  };
  const untouched = applyEvidencePolicy(sourced, meerut);
  assert.equal(untouched.added.length, 0);
  assert.equal(untouched.skipped, 'already-sourced');
  assert.equal(untouched.plan.tools[0].query, 'meerut metropolitan city status 2025', 'planner query preserved');
  pass('a plan that already searches is left alone');

  // Artifact-only plans belong to the deterministic media paths — never converted.
  const chartOnly = { tools: [{ tool: 'chart' as const, query: 'population of indian cities' }], memoryExtract: false };
  const artefact = applyEvidencePolicy(chartOnly, assessEvidenceNeed('draw a chart of the population of indian cities'));
  assert.equal(artefact.added.length, 0);
  assert.equal(artefact.skipped, 'artifact-only');
  assert.deepEqual(artefact.plan.tools.map(step => step.tool), ['chart']);
  pass('chart-only plans stay deterministic');

  // No evidence needed → no change, whatever the plan.
  const noNeed = applyEvidencePolicy(emptyPlan, assessEvidenceNeed('write a poem about the monsoon'));
  assert.equal(noNeed.added.length, 0);
  assert.equal(noNeed.skipped, 'not-required');
  pass('messages that need nothing are not searched');

  // Cap: an artefact at the end of a full plan survives the insertion.
  const full = {
    tools: [
      { tool: 'dictionary' as const, query: 'metro' },
      { tool: 'translate' as const, query: 'metro city in hindi' },
      { tool: 'sentiment' as const, query: 'metro' },
      { tool: 'grammar' as const, query: 'meerut is a metro city' },
      { tool: 'quiz' as const, query: 'indian cities' },
      { tool: 'image_generate' as const, query: 'city skyline at dusk' },
    ],
    memoryExtract: true,
  };
  const capped = applyEvidencePolicy(full, meerut, { limit: 6 });
  assert.equal(capped.plan.tools.length, 6, 'cap respected');
  assert.equal(capped.plan.tools.at(-1)?.tool, 'image_generate', 'the artefact is never trimmed');
  assert.equal(capped.added.includes('web_search'), true, 'evidence still gets a slot');
  assert.equal((capped.plan.tools as Array<{ tool: string }>).some(step => step.tool === 'web_search'), true);
  pass('evidence insertion keeps the cap and the artefact');

  // Kill switch is honoured.
  process.env.SOHAM_EVIDENCE_POLICY_DISABLED = '1';
  assert.equal(isEvidencePolicyDisabled(), true);
  delete process.env.SOHAM_EVIDENCE_POLICY_DISABLED;
  assert.equal(isEvidencePolicyDisabled(), false);
  pass('SOHAM_EVIDENCE_POLICY_DISABLED works as a rollback lever');

  // ─── 3) Answer completion: a chart brings its numbers ────────────────────────

  const chartTable = [
    '| Rank | City | Population |',
    '|---|---|---|',
    '| 1 | Mumbai | 20,411,274 |',
    '| 2 | Delhi | 16,787,941 |',
    '| 3 | Bengaluru | 8,443,675 |',
    '| 4 | Hyderabad | 6,809,970 |',
    '| 5 | Ahmedabad | 5,570,585 |',
  ].join('\n');

  const chartToolResult = {
    tool: 'chart',
    ok: true,
    output: 'chart ok',
    chart: {
      title: "Population of India's Largest Cities",
      tableMarkdown: chartTable,
      imageDataUri: 'data:image/svg+xml;base64,PHN2Zy8+',
      note: 'Census 2011 municipal populations; plotted as a bar chart.',
    },
  };

  // The exported turn, verbatim: a title and nothing else.
  const exported = completeAnswerWithChart("Population of India's Largest Cities", [chartToolResult]);
  assert.equal(exported.appended, true, 'a title-only reply must gain its table');
  assert.equal(hasMarkdownTable(exported.text), true);
  assert.match(exported.text, /\| 1 \| Mumbai \| 20,411,274 \|/);
  assert.doesNotMatch(exported.text, /\*\*Population of India's Largest Cities\*\*/, 'title not duplicated');
  assert.match(exported.text, /Census 2011/, 'the chart note travels with the table');
  pass('title-only chart reply gains the plotted table');

  // A real answer with prose keeps the prose and gains the table after it.
  const proseOnly = completeAnswerWithChart('Mumbai is far and away the largest city in India.', [chartToolResult]);
  assert.equal(proseOnly.appended, true);
  assert.equal(proseOnly.text.startsWith('Mumbai is far and away'), true);
  assert.equal(hasMarkdownTable(proseOnly.text), true);
  pass('prose reply gains the table, order preserved');

  // Already complete → untouched, byte for byte.
  const withTable = `Here are the five cities.\n\n${chartTable}\n\nMumbai leads.`;
  const complete = completeAnswerWithChart(withTable, [chartToolResult]);
  assert.equal(complete.appended, false);
  assert.equal(complete.text, withTable);
  pass('a reply that already has a table is untouched');

  // Prose that lists the numbers is a body too — no duplicate table.
  const proseNumbers = completeAnswerWithChart(
    'Mumbai (20,411,274) leads, followed by Delhi (16,787,941), Bengaluru (8,443,675), Hyderabad (6,809,970) and Ahmedabad (5,570,585).',
    [chartToolResult],
  );
  assert.equal(proseNumbers.appended, false, 'quoted values are enough');
  pass('a prose listing of every plotted value is not duplicated');

  // No chart at all → never touched.
  const noChart = completeAnswerWithChart('Delhi is the capital of India.', [{ tool: 'web_search', ok: true, output: 'x' }]);
  assert.equal(noChart.appended, false);
  assert.equal(noChart.text, 'Delhi is the capital of India.');
  assert.equal(findChartArtifact([{ tool: 'web_search', ok: true }]), null);
  pass('replies without a chart are untouched');

  // Empty reply → the table is the reply.
  const emptyAnswer = completeAnswerWithChart('', [chartToolResult]);
  assert.equal(emptyAnswer.appended, true);
  assert.equal(emptyAnswer.text.startsWith("**Population of India's Largest Cities**"), true);
  pass('an empty reply becomes title + table, never an empty bubble');

  // A chart result without a table (image-only artifact) is ignored, not guessed.
  const noTable = { tool: 'chart', ok: true, chart: { title: 'Something', imageDataUri: 'data:image/svg+xml;base64,AA' } };
  assert.equal(findChartArtifact([noTable]), null);
  assert.equal(completeAnswerWithChart('hi', [noTable]).appended, false);
  pass('a chart artifact with no table is never invented into one');

  // Streaming suffix: exactly what was added.
  const suffix = chartCompletionSuffix('Population of India\'s Largest Cities', exported.text);
  assert.equal(`Population of India's Largest Cities${suffix}`, exported.text);
  assert.match(suffix, /^\n\n\| Rank \|/);
  pass('the streamed suffix is exactly the appended block');

  // ─── 4) Table detection: pipes are not tables ────────────────────────────────

  assert.equal(hasMarkdownTable('run `cat file | grep x | head`'), false, 'shell pipes are not a table');
  assert.equal(hasMarkdownTable('a | b'), false, 'a single pipe pair is not a table');
  assert.equal(hasMarkdownTable('| a | b |'), false, 'a header with no delimiter is not a table');
  assert.equal(hasMarkdownTable('| a | b |\n| --- | --- |\n| 1 | 2 |'), true);
  assert.equal(hasMarkdownTable('| a | b |\n|:--|--:|\n| 1 | 2 |'), true, 'alignment syntax counts');
  pass('markdown table detection is strict');

  // ─── 5) End to end: a model that forgot still runs the tool ──────────────────

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error('offline test'); }) as typeof fetch;
  try {
    // The exported turn: the planner returned an empty plan and the model then
    // answered "is meerut a metro city" from memory. Now the policy completes it.
    const remembered = await runSohamAgent('is meerut a metro city', [], {
      deps: { generateText: async () => '{"tools":[],"memory_extract":false}' },
      runners: {
        web_search: async (query: string) => ({
          tool: 'web_search',
          query,
          ok: true,
          output: 'Meerut is a municipal corporation city in Uttar Pradesh and part of the NCR.',
          sources: [{ title: 'Meerut — Wikipedia', url: 'https://en.wikipedia.org/wiki/Meerut' }],
        }),
      },
    });
    assert.equal(remembered.plannedBy, 'model');
    assert.deepEqual(remembered.plannedTools, ['web_search'], 'the missing lookup ran anyway');
    assert.deepEqual(remembered.evidenceAdded, ['web_search']);
    assert.deepEqual(remembered.evidenceReasons, ['administrative-status']);
    assert.equal(remembered.results.length, 1);
    assert.equal(remembered.results[0].ok, true);
    assert.match(remembered.results[0].output, /municipal corporation/);
    pass('empty model plan for "is meerut a metro city" now runs web_search');

    // A dead planner must not mean an unsourced answer either.
    const plannerDead = await runSohamAgent('is meerut a metro city', [], {
      deps: { generateText: async () => { throw new Error('no models configured'); } },
      runners: {
        web_search: async (query: string) => ({ tool: 'web_search', query, ok: true, output: 'Meerut: metro-adjacent, NCR.' }),
      },
    });
    assert.equal(plannerDead.plannedBy, 'fallback');
    assert.deepEqual(plannerDead.plannedTools, ['web_search']);
    assert.equal(plannerDead.results[0]?.ok, true);
    pass('a failed planner still yields a sourced answer');

    // Ordinary messages are untouched by all of this: no tool, no latency.
    const chitChat = await runSohamAgent('thanks, that helps', [], {
      deps: { generateText: async () => '{"tools":[],"memory_extract":false}' },
    });
    assert.deepEqual(chitChat.plannedTools, []);
    assert.deepEqual(chitChat.evidenceAdded ?? [], []);
    assert.equal(chitChat.results.length, 0);
    pass('chit-chat stays model-only through the same path');

    // The planner's own tool is never second-guessed.
    const plannerChose = await runSohamAgent('is meerut a metro city', [], {
      deps: { generateText: async () => '{"tools":[{"tool":"wikipedia","args":{"query":"Meerut"}}]}' },
      runners: {
        wikipedia: async (query: string) => ({ tool: 'wikipedia', query, ok: true, output: 'Meerut is a city in Uttar Pradesh.' }),
        web_search: async () => { throw new Error('must not run — the plan was already sourced'); },
      },
    });
    assert.deepEqual(plannerChose.plannedTools, ['wikipedia']);
    assert.deepEqual(plannerChose.evidenceAdded ?? [], []);
    pass('a planner that already sourced the answer is left alone');

    const chartPlan = await runSohamAgent('draw a chart of the population of indian cities', [], {
      deps: { generateText: async () => '{"tools":[{"tool":"chart","args":{"query":"population of indian cities"}}]}' },
      runners: {
        chart: async (query: string) => ({ tool: 'chart', query, ok: true, output: 'chart ok' }),
        web_search: async () => { throw new Error('must not run — chart-only plans are deterministic'); },
      },
    });
    assert.deepEqual(chartPlan.plannedTools, ['chart']);
    pass('the chart short-circuit path is not converted into research');
  } finally {
    globalThis.fetch = realFetch;
  }

  // ─── 6) The promise is actually in the prompt ────────────────────────────────

  assert.match(EVIDENCE_RULES, /chart/i, 'the prompt must mention charts');
  assert.match(EVIDENCE_RULES, /markdown table/i, 'the prompt must ask for the table');
  assert.match(EVIDENCE_RULES, /playback did NOT start/, 'existing media rule intact');
  pass('EVIDENCE_RULES carries the table promise');

  console.log('\nGrounding suite: ALL PASS');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
