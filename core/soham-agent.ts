import { resolveDataFollowup } from '../utils/followup-context';
/**
 * SOHAM Agent — model-driven tool planning & multi-step execution
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * NOT the regex intent detector. The MODEL decides which SOHAM tools this
 * user request needs — web search (which already reads the top pages),
 * Wikipedia, playback, charts, image generation, memory extraction, … —
 * using the capability manifest below, then the executor runs the plan and
 * the synthesis model answers from grounded tool output.
 *
 * Flow per message:
 *   user message + short history
 *     → planToolCalls()      (model, strict JSON, ≤6 tools, 3.5s cap)
 *     → withEvidencePolicy() (code: adds the lookup a model forgot to ask for)
 *     → executeAgentPlan()   (parallel, per-tool 30s cap, never throws)
 *     → synthesis            (existing streamed generation)
 *
 * Degradation contract: ANY planner failure (no models, bad JSON, timeout)
 * falls back to the legacy regex tool (executeSohamTool), and the evidence
 * policy still runs there — a dead planner must not mean an unsourced answer.
 * SOHAM_AGENT_DISABLED=1 disables the agent entirely (instant rollback lever);
 * SOHAM_EVIDENCE_POLICY_DISABLED=1 disables only the policy.
 *
 * Why the policy exists: tool choice is model work, but *"may I answer from
 * memory"* is not a question to trust a model with — see core/evidence-policy.ts.
 *
 * Callers that want to act on the plan BEFORE building context (e.g. the
 * image/chart short-circuits in the chat routes) call planToolCalls() once
 * and pass the plan into buildSohamPromptContext({ agentPlan }).
 */

import { z } from 'zod';
import { generateWithSmartFallback } from '../routing/smart-fallback';
import {
  executeSohamTool,
  runToolByName,
  type SohamToolName,
  type SohamToolResult,
  type ConversationTurnLike,
} from '../tools/agent-tools';
import { stripInjectedContext } from '../utils/clean-message';
import {
  applyEvidencePolicy,
  assessEvidenceNeed,
  isEvidencePolicyDisabled,
  type EvidenceReason,
} from './evidence-policy';
import { logger } from '../utils/logger';

// ─── Capability manifest — what SOHAM can do (kept next to the tools) ─────────

export interface CapabilityEntry {
  name: SohamToolName;
  does: string;
  when: string;
}

export const CAPABILITY_MANIFEST: CapabilityEntry[] = [
  { name: 'web_search',     does: 'Search the live web (Tavily/Wikipedia/DDG) and READ the top 3 pages in full', when: 'ONLY when live, recent/post-cutoff, or current real-world info is strictly needed (e.g. current officeholders, recent releases, live events, explicit "search the web"). NEVER for general knowledge, coding, math, concepts, explanations, opinions, or creative writing.' },
  { name: 'web_read',       does: 'Read one specific page URL in full', when: 'the user pastes/links a URL or asks about a specific page' },
  { name: 'wikipedia',      does: 'Look up an encyclopedic article (title + extract)', when: 'definitions, history, biographies, well-known facts — quick verified background' },
  { name: 'news_search',    does: 'Latest news on a topic', when: 'breaking news, "latest", "what happened", headlines' },
  { name: 'weather_search', does: 'Live weather & forecast', when: 'temperature, rain, humidity, forecast for a place' },
  { name: 'sports_search',  does: 'Live scores & match updates', when: 'IPL, cricket, football, scores, fixtures, tournaments' },
  { name: 'finance_search', does: 'Stock/crypto/forex/commodity/index prices', when: 'prices of stocks, BTC/ETH, nifty, sensex, gold, usd/inr' },
  { name: 'fact_check',     does: 'Verify a specific claim', when: '"is it true that…", fact-check, verify' },
  { name: 'dictionary',     does: 'Define a word', when: 'define X, meaning of X' },
  { name: 'translate',      does: 'Translate text between languages', when: 'translate X to Y' },
  { name: 'sentiment',      does: 'Analyze tone/sentiment of given text', when: 'sentiment/tone of a review, message, comment' },
  { name: 'grammar',        does: 'Fix grammar & proofread', when: 'fix/correct my English, proofread' },
  { name: 'quiz',           does: 'Generate a quiz/flashcards on a topic', when: 'quiz me, test me on, make flashcards' },
  { name: 'recipe',         does: 'Find a recipe', when: 'how to make/cook X, ingredients for X' },
  { name: 'joke',           does: 'Tell a joke', when: 'joke, pun, roast, riddle' },
  { name: 'play_video',     does: 'Play a video/song on YouTube inside the chat', when: 'play X, watch X — including "play them/it" referring to a previous list' },
  { name: 'chart',          does: 'Draw a deterministic SVG data chart + markdown table', when: 'chart/graph/plot/visualise NUMBERS (real data or well-known published figures)' },
  { name: 'image_generate', does: 'Generate artwork/illustration/poster', when: 'draw me / generate an image / a picture / poster — NEVER for charts or data' },
  { name: 'summarize',      does: 'Summarize a long text', when: 'summarize THIS text (paste), or condense provided content' },
];

export const KNOWN_TOOL_NAMES = new Set<SohamToolName>(CAPABILITY_MANIFEST.map(c => c.name));

// ─── Plan types + validation ──────────────────────────────────────────────────

export interface AgentPlanTool {
  tool: SohamToolName;
  query: string;
  why?: string;
}

export interface AgentPlan {
  tools: AgentPlanTool[];
  /** false when the model judged the turn has nothing durable to remember */
  memoryExtract: boolean;
}

const MAX_TOOLS_PER_PLAN = 6;

const PlanStepSchema = z.object({
  tool: z.string(),
  args: z.union([z.string(), z.object({ query: z.string().optional() }).passthrough()]).optional(),
  query: z.string().optional(),
  why: z.string().optional(),
});

// tools array deliberately uncapped here — normalizePlan slices to the cap,
// so an over-eager model degrades to "first N valid steps", not a total fallback
const PlanSchema = z.object({
  tools: z.array(PlanStepSchema).default([]),
  memory_extract: z.boolean().optional(),
});

function parsePlanJson(raw: string): z.infer<typeof PlanSchema> | null {
  // Strip markdown fences the model may add despite instructions
  let text = raw.trim().replace(/```(?:json)?\s*/gi, '').replace(/```/g, '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return PlanSchema.parse(JSON.parse(text.slice(start, end + 1)));
  } catch {
    return null;
  }
}

/** Normalize a raw parsed plan: known tools only, deduped, capped. */
export function normalizePlan(raw: z.infer<typeof PlanSchema> | null): AgentPlan | null {
  if (!raw) return null;
  const seen = new Set<string>();
  const tools: AgentPlanTool[] = [];
  for (const step of raw.tools) {
    const name = step.tool as SohamToolName;
    if (!KNOWN_TOOL_NAMES.has(name)) continue;
    const query = String(
      (typeof step.args === 'string' ? step.args : step.args?.query) ?? step.query ?? '',
    ).trim().slice(0, 500);
    if (!query) continue;
    const key = `${name}:${query.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    tools.push({ tool: name, query, why: step.why?.slice(0, 200) });
    if (tools.length >= MAX_TOOLS_PER_PLAN) break;
  }
  return { tools, memoryExtract: raw.memory_extract !== false };
}

// ─── Deterministic plan completion ───────────────────────────────────────────

/*
 * The planner is a model, and models drop parts of multi-part messages. One
 * observed turn asked for three things — "play 'imagine dragon' … generate an
 * image of what that hook's state tree looks like … write heoster 100 times" —
 * and came back with a play_video-only plan: no image was generated, and the
 * synthesis model filled the gap with a fabricated quickchart.io image URL.
 *
 * A missing search tool degrades a reply; a missing *media* request breaks the
 * answer, so an explicit image instruction is restored deterministically after
 * planning. Deliberately narrow: the message must *instruct* a picture (verb +
 * image noun, or "<image noun> of …") and must not be a question *about* image
 * generation — "how do I generate an image in Python" is an explanation, and
 * rendering a picture there would be noise plus a wasted free-tier call.
 */
const IMAGE_NOUN = '(?:image|picture|photo|illustration|artwork|poster|logo|drawing|painting|avatar|wallpaper|icon)';

const IMAGE_ACTION_RE = new RegExp(
  `\\b(?:generate|create|draw|make|design|render|paint|sketch|illustrate)\\s+(?:me\\s+)?(?:an?\\s+|the\\s+|this\\s+|that\\s+)?${IMAGE_NOUN}\\b`,
  'i',
);
const IMAGE_OF_RE = new RegExp(`\\b${IMAGE_NOUN}\\s+(?:of|showing|depicting)\\b`, 'i');

/** Messages that talk *about* images/code instead of asking SOHAM to draw one. */
const IMAGE_META_TALK_RE =
  /(?:^|\b)(?:how\s+(?:to|do|can|should|would)|what\s+(?:is|are)|why\s+(?:is|do)|tutorial|guide|documentation|docs?|code\s+(?:to|that|for)|script\s+(?:to|that|for)|snippet|with\s+(?:python|javascript|typescript|node\.?js|react)\b|prompt\s+(?:for|to|in)\b)/i;

/**
 * Cut a following, unrelated instruction off an image subject:
 * "…what the state tree looks like. and write heoster 100 times" →
 * "what the state tree looks like".
 */
function trimTrailingInstruction(text: string): string {
  return text
    .replace(/[.;!?]?\s+(?:and\s+)?(?:then\s+)?(?:please\s+)?(?:also\s+)?(?:write|repeat|list|tell|explain|answer|calculate|say|type|print|count|play|search|summari[sz]e)\b[\s\S]*$/i, '')
    .replace(/[,;]?\s+(?:and|then|plus)\s+(?:also\s+)?(?:write|repeat|list|tell|explain|count|print|say)\b[\s\S]*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The picture the user asked for, as a prompt for the image pipeline, or null
 * when the message is not an image request. Exported for the regression tests.
 */
export function extractImageRequestSubject(message: string): string | null {
  const text = stripInjectedContext(message);
  if (!text) return null;
  if (!IMAGE_ACTION_RE.test(text) && !IMAGE_OF_RE.test(text)) return null;
  if (IMAGE_META_TALK_RE.test(text)) return null;

  const nounClause = text.match(
    new RegExp(`\\b(${IMAGE_NOUN})\\s+(of|showing|depicting)\\s+([\\s\\S]+)$`, 'i'),
  );
  if (nounClause) {
    const subject = trimTrailingInstruction(nounClause[3]);
    if (subject.length >= 2) {
      return `${nounClause[1].toLowerCase()} ${nounClause[2].toLowerCase()} ${subject}`.slice(0, 300);
    }
  }

  const actionClause = text.match(
    new RegExp(
      `\\b(?:generate|create|draw|make|design|render|paint|sketch|illustrate)\\s+(?:me\\s+)?(?:an?\\s+|the\\s+|this\\s+|that\\s+)?(${IMAGE_NOUN})\\s*([\\s\\S]*)$`,
      'i',
    ),
  );
  if (actionClause) {
    const noun = actionClause[1].toLowerCase();
    const rest = trimTrailingInstruction(actionClause[2]);
    return (rest ? `${noun} ${rest}` : noun).slice(0, 300);
  }

  const whole = trimTrailingInstruction(text);
  if (whole.length < 2) return null;
  return whole.slice(0, 300);
}

/**
 * Restore an explicit media request the model's plan dropped. A plan that
 * already carries image_generate or chart is left untouched (no duplicates, no
 * chart→image downgrade).
 */
export function augmentPlanWithExplicitRequests(plan: AgentPlan, userMessage: string): AgentPlan {
  /*
   * Only a plan the model already committed to a tool for. An empty plan stays
   * empty: the routes short-circuit a plan whose every step is image_generate
   * into a terminal "here's your image" reply, so completing an empty plan for
   * "generate an image of a cat and write a poem" would silently drop the poem.
   * (The empty-plan image gap is a planner-quality issue with its own fix in
   * the prompt, not something to paper over here.)
   */
  if (plan.tools.length === 0) return plan;
  if (plan.tools.some(step => step.tool === 'image_generate' || step.tool === 'chart')) return plan;
  const subject = extractImageRequestSubject(userMessage);
  if (!subject) return plan;
  // Append, and keep the image step even when the plan is already at the cap:
  // the media request is the one the user will notice missing.
  const kept = plan.tools.slice(0, MAX_TOOLS_PER_PLAN - 1);
  return {
    ...plan,
    tools: [...kept, { tool: 'image_generate', query: subject, why: 'explicit image request in the message' }],
  };
}

// ─── Planner ──────────────────────────────────────────────────────────────────

/**
 * Planner-worthiness gate — the cheap question "is this message worth a
 * planner round at all?" that the codebase previously never asked (the model
 * was consulted on literally every message, including "hi").
 *
 * Returns FALSE only for pure pleasantries/acknowledgements/goodbyes with no
 * URLs and no digits — the model could not possibly select a tool there.
 * Anything with a URL, a digit, or any non-pleasantry word goes to the
 * planner. Skipping returns the zero-tool plan with memory_extract:false,
 * which is also the correct verdict for those turns.
 */
const PLEASANTRY_PHRASES: readonly string[] = [
  // multi-word first (longest match wins during stripping)
  'how are you doing today', 'how are you doing', 'how are you today', 'how are you',
  'how is it going', "how's it going", "hows it going", 'how are things', 'how you doing',
  'good morning', 'good afternoon', 'good evening', 'good night', 'good day',
  'thank you so much', 'thank you very much', 'thanks so much', 'thanks a lot', 'thank you', 'thanks',
  'see you later', 'see you soon', 'see you around', 'see ya', 'see you', 'bye bye',
  'what is up', "what's up", "whats up", "wassup", 'how do you do',
  'sounds good', 'sure thing', 'got it', 'take care', 'good to see you',
  'you there', 'are you ok', 'are you there',
  // single words
  'hi', 'hii', 'hiii', 'hey', 'heyy', 'hello', 'helloo', 'hiya', 'yo', 'sup',
  'morning', 'afternoon', 'evening',
  'thx', 'ty',
  'ok', 'okay', 'k', 'kk', 'alright', 'all right', 'cool', 'great', 'nice', 'awesome', 'amazing', 'perfect', 'brilliant', 'wonderful', 'good', 'fine',
  'yes', 'yep', 'yeah', 'yup', 'sure', 'no', 'nope', 'nah', 'right',
  'bye', 'goodbye', 'later', 'goodnight', 'night', 'there',
  'who are you', 'what are you', 'test', 'ping',
].sort((a, b) => b.length - a.length);

const PLEASANTRY_RE = new RegExp(
  `\\b(?:${PLEASANTRY_PHRASES.map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`,
  'gi',
);

function escapeRemnant(text: string): string {
  return text.replace(PLEASANTRY_RE, ' ').replace(/\s+/g, ' ').trim();
}

/** True when the message should go through the planner model; false to skip straight to the zero-tool plan. */
export function isPlannerWorthy(message: string): boolean {
  if (!message || !message.trim()) return false;
  if (/https?:\/\//i.test(message)) return true; // URLs → web_read
  const normalized = message.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized) return false; // emoji-only / punctuation-only
  if (/\d/.test(normalized)) return true; // scores, prices, dates, math
  return escapeRemnant(normalized).length > 0;
}

const PLANNER_SYSTEM = `You are SOHAM's tool planner. SOHAM is a Self-Organising Hyper-Adaptive Machine.
Given the user's message and the recent conversation, decide which tools (if any) are needed to answer perfectly.

Return JSON ONLY — no prose:
{"tools":[{"tool":"<name>","args":{"query":"<exact query or the user's phrasing>"},"why":"<short reason>"}],"memory_extract":true|false}

Rules:
- Empty tools [] is CORRECT and PREFERRED for greetings, chit-chat, opinions, general knowledge, coding/debugging, math, explanations, creative writing, advice, jokes-without-request, and anything you know confidently.
- NEVER call web_search unless live/recent/external web data is genuinely required to answer accurately (or the user explicitly asks to search).
- TREAT THESE AS REQUIRING A SEARCH even when you feel certain: any statistic or quantity (population, GDP, count of districts/cities/users), any ranking or comparison ("largest/top N/best …"), any classification or status ("is X a metro city / a district / legal / recognised"), any current office holder, any price, and anything dated this year or later. Your memory has a cutoff you cannot see; the tool does not.
- Resolve "this match/game" using the most recent explicit user teams and video subject. Never switch year/tournament based on a similarly named old result. For match details/scores use sports_search. If identity remains ambiguous, ask for teams/date/tournament.
- Tool failures, empty results, and web snippets are not verified live data. Never invent missing scores or weather. Use only sources relevant to the resolved subject; unrelated sources must not support an answer.
- Use the FEWEST tools that fully answer. Max ${MAX_TOOLS_PER_PLAN}.
- web_search already READS the top 3 pages — do not add web_read for the same topic. web_read is ONLY for explicit URLs/pages the user wants opened.
- Wikipedia is for quick encyclopedic background; pair it with web_search when freshness matters.
- play_video for any "play"/"watch" request — including "them"/"it", which may reference a previous list. Its args.query must be ONLY what to play (a song/video title, e.g. "imagine dragon"), never the whole message.
- A message can ask for SEVERAL things ("play X while I … and draw Y"). Plan one step per part you can serve; never drop an explicit image request because another tool is also needed.
- chart ONLY for real numbers or well-known published figures. image_generate ONLY for artwork — never for data.
- timer / alarm / reminder / countdown requests: tools=[] — they are pure clock math answered with the TODAY line in the system prompt (state the end time; SOHAM has no timer tool and cannot alert anyone).
- memory_extract=false ONLY when the turn has nothing durable to remember (greeting, thanks, one-word reply).
- Never invent tool names. Use the exact names from the list.

Available tools:
${CAPABILITY_MANIFEST.map(c => `- ${c.name}: ${c.does} — call when: ${c.when}`).join('\n')}`;

export interface PlannerDeps {
  /** Test seam — defaults to the smart-fallback generator. Returns the model's raw text. */
  generateText?: (args: { prompt: string; systemPrompt: string }) => Promise<string | null>;
}

async function defaultGenerateText(args: { prompt: string; systemPrompt: string }): Promise<string | null> {
  const result = await generateWithSmartFallback({
    prompt: args.prompt,
    systemPrompt: args.systemPrompt,
    history: [],
    params: { temperature: 0, maxOutputTokens: 512 },
    category: 'general',
  });
  return result?.response?.text ?? null;
}

/**
 * Ask the model what this request needs. Returns null on ANY failure —
 * callers must then fall back to the legacy deterministic tool detection.
 */
export async function planToolCalls(
  userMessage: string,
  history: ConversationTurnLike[] = [],
  deps: PlannerDeps = {},
): Promise<AgentPlan | null> {
  userMessage = resolveDataFollowup(userMessage, history);
  const historyBlock = history.slice(-8)
    .map(t => `${t.role === 'user' ? 'User' : 'Assistant'}: ${String(t.content).slice(0, 400)}`)
    .join('\n');

  // Planner-worthiness gate — pure pleasantries skip the model entirely and
  // get the correct verdict for free (no tools, nothing worth remembering).
  if (!isPlannerWorthy(userMessage)) {
    logger.info('[Agent] Planner skipped — trivial pleasantry, no tools needed');
    return { tools: [], memoryExtract: false };
  }
  const prompt =
    (historyBlock ? `Recent conversation:\n${historyBlock}\n\n` : '') +
    `User's message: ${userMessage.slice(0, 2000)}\n\nPlan the tools (JSON only):`;

  let plannerTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const generateText = deps.generateText ?? defaultGenerateText;
    const raw = await Promise.race([
      generateText({ prompt, systemPrompt: PLANNER_SYSTEM }),
      // A plan is a tiny JSON decision (maxOutputTokens 512) — healthy providers
      // answer in <2s. When the free pool is stalling, don't burn 10s of dead
      // air before the regex fallback engages.
      new Promise<null>(resolve => { plannerTimer = setTimeout(() => resolve(null), 3_500); }),
    ]);
    if (!raw) { logger.warn('[Agent] Planner timed out or returned nothing'); return null; }
    const plan = normalizePlan(parsePlanJson(raw));
    if (!plan) {
      logger.warn('[Agent] Planner returned unparseable plan', { raw: raw.slice(0, 200) });
      return plan;
    }
    const completed = augmentPlanWithExplicitRequests(plan, userMessage);
    if (completed.tools.length !== plan.tools.length) {
      logger.info('[Agent] Added image_generate — the model plan dropped an explicit image request');
    }
    return completed;
  } catch (err) {
    logger.warn('[Agent] Planner failed', { error: err instanceof Error ? err.message : String(err) });
    return null;
  } finally {
    if (plannerTimer) clearTimeout(plannerTimer);
  }
}

// ─── Executor ─────────────────────────────────────────────────────────────────

export type ToolRunner = (query: string, ctx: ToolRunContext) => Promise<SohamToolResult>;

export interface ToolRunContext {
  history: ConversationTurnLike[];
  userId?: string;
}

const TOOL_TIMEOUT_MS = 30_000;
const RESULT_OUTPUT_CAP = 2_200;

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.finally(() => { if (timer) clearTimeout(timer); }),
    new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), ms); }),
  ]);
}

export const DEFAULT_RUNNERS: Record<SohamToolName, ToolRunner> = Object.fromEntries(
  CAPABILITY_MANIFEST.map(({ name }) => [name, (query: string, ctx: ToolRunContext) => runToolByName(name, query, ctx.history)]),
) as Record<SohamToolName, ToolRunner>;

/**
 * Run a plan in parallel. Never throws — every step resolves to a
 * SohamToolResult (ok:false on error/timeout). Output capped per step.
 */
export async function executeAgentPlan(
  plan: AgentPlan,
  ctx: ToolRunContext,
  opts: { runners?: Partial<Record<SohamToolName, ToolRunner>>; timeoutMs?: number } = {},
): Promise<SohamToolResult[]> {
  const timeoutMs = opts.timeoutMs ?? TOOL_TIMEOUT_MS;
  const steps = plan.tools.slice(0, MAX_TOOLS_PER_PLAN);
  const settled = await Promise.allSettled(steps.map(step => {
    const runner = opts.runners?.[step.tool] ?? DEFAULT_RUNNERS[step.tool];
    return withTimeout(
      runner(step.query, ctx),
      timeoutMs,
      { tool: step.tool, query: step.query, ok: false, output: `${step.tool} timed out.` } as SohamToolResult,
    );
  }));
  return settled.map((r, i) => {
    const tool = steps[i].tool;
    if (r.status === 'fulfilled') return { ...r.value, output: r.value.output.slice(0, RESULT_OUTPUT_CAP) };
    return { tool, query: steps[i].query, ok: false, output: `${tool} failed: ${String(r.reason)}` };
  });
}

export interface AgentRunResult {
  results: SohamToolResult[];
  plannedBy: 'model' | 'fallback';
  plannedTools: string[];
  memoryExtract: boolean;
  /**
   * Lookups the deterministic evidence policy contributed on top of the plan.
   * Empty when the plan was already sourced (or the policy was disabled).
   */
  evidenceAdded?: SohamToolName[];
  /** Which rules fired. Ops/debug detail, never shown to the user. */
  evidenceReasons?: EvidenceReason[];
}

export interface EvidencePlanResult {
  plan: AgentPlan;
  added: SohamToolName[];
  reasons: EvidenceReason[];
}

/**
 * Run the plan through the evidence policy.
 *
 * Model-planned or not, the question "may this be answered from memory alone?"
 * is answered in code — that is the whole point. A model that forgot to search
 * (or a planner that timed out) still gets the tool it needed.
 */
export function withEvidencePolicy(plan: AgentPlan, userMessage: string): EvidencePlanResult {
  if (isEvidencePolicyDisabled()) return { plan, added: [], reasons: [] };
  const assessment = assessEvidenceNeed(userMessage);
  if (!assessment.required) return { plan, added: [], reasons: [] };

  const applied = applyEvidencePolicy(plan, assessment, { limit: MAX_TOOLS_PER_PLAN });
  if (applied.added.length > 0) {
    logger.info('[Agent] Evidence policy added a lookup the plan omitted', {
      tools: applied.added,
      reasons: assessment.reasons,
    });
  } else if (applied.skipped === 'artifact-only') {
    logger.info('[Agent] Evidence policy deferred to the deterministic artifact path', {
      reasons: assessment.reasons,
    });
  }
  return { plan: applied.plan, added: applied.added, reasons: assessment.reasons };
}

/** Ops kill-switch: SOHAM_AGENT_DISABLED=1 bypasses the model planner entirely. */
export function isSohamAgentDisabled(): boolean {
  return process.env.SOHAM_AGENT_DISABLED === '1';
}

/**
 * Plan + execute. Pass `opts.plan` when the caller already planned (e.g. to
 * inspect short-circuits first) — otherwise planning happens here.
 */
export async function runSohamAgent(
  userMessage: string,
  history: ConversationTurnLike[] = [],
  opts: { plan?: AgentPlan | null; deps?: PlannerDeps; userId?: string; runners?: Partial<Record<SohamToolName, ToolRunner>> } = {},
): Promise<AgentRunResult> {
  if (isSohamAgentDisabled()) {
    const legacy = await executeSohamTool(userMessage, history).catch(() => null);
    return { results: legacy ? [legacy] : [], plannedBy: 'fallback', plannedTools: legacy ? [legacy.tool] : [], memoryExtract: true };
  }

  let plan = opts.plan !== undefined ? opts.plan : await planToolCalls(userMessage, history, opts.deps);

  if (!plan) {
    /*
     * Legacy safety net — the pre-agent behavior. The evidence policy runs here
     * too: a dead planner is exactly when a model is most likely to be left
     * answering a research question from memory. A regex skill hit (joke,
     * translate, play …) is respected as-is; only a genuinely empty result is
     * completed with the lookup the message needed.
     */
    const legacy = await executeSohamTool(userMessage, history).catch(() => null);
    if (legacy) {
      return { results: [legacy], plannedBy: 'fallback', plannedTools: [legacy.tool], memoryExtract: true };
    }
    const rescued = withEvidencePolicy({ tools: [], memoryExtract: true }, userMessage);
    if (rescued.added.length === 0) {
      return { results: [], plannedBy: 'fallback', plannedTools: [], memoryExtract: true };
    }
    const rescuedResults = await executeAgentPlan(rescued.plan, { history, userId: opts.userId }, { runners: opts.runners });
    return {
      results: rescuedResults,
      plannedBy: 'fallback',
      plannedTools: rescued.plan.tools.map(step => step.tool),
      memoryExtract: true,
      evidenceAdded: rescued.added,
      evidenceReasons: rescued.reasons,
    };
  }

  const resolved = resolveDataFollowup(userMessage, history);
  const isMatchFollowup = resolved !== userMessage && /\b(?:vs|versus)\b/i.test(resolved);
  if (isMatchFollowup) {
    // A clearly anchored match follow-up must not silently become no-tool
    // hallucination or an unrelated planner search.
    plan = { ...plan, tools: [{ tool: 'sports_search', query: resolved, why: 'Resolve the user’s explicit match reference' }] };
  }

  // Grounding gate: a model plan that skipped the lookup still gets it.
  const policed = withEvidencePolicy(plan, userMessage);
  plan = policed.plan;
  const evidenceAdded = policed.added;
  const evidenceReasons = policed.reasons;

  if (plan.tools.length === 0) {
    return {
      results: [],
      plannedBy: 'model',
      plannedTools: [],
      memoryExtract: plan.memoryExtract,
      evidenceAdded,
      evidenceReasons,
    };
  }

  const executionPlan = resolved !== userMessage ? { ...plan, tools: plan.tools.map(step => ['web_search', 'sports_search', 'weather_search'].includes(step.tool) ? { ...step, query: resolved } : step) } : plan;
  const results = await executeAgentPlan(executionPlan, { history, userId: opts.userId }, { runners: opts.runners });
  return {
    results,
    plannedBy: 'model',
    plannedTools: plan.tools.map(t => t.tool),
    memoryExtract: plan.memoryExtract,
    evidenceAdded,
    evidenceReasons,
  };
}
