/**
 * Evidence policy — when SOHAM must look something up, decided without a model.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * The planner (`core/soham-agent.ts`) is a model. That is the right tool for
 * "which of fifty capabilities does this turn need", but it is the wrong thing
 * to trust for "may I answer this from memory alone" — a model asked that
 * question answers *yes* about its own training data, and its training data has
 * a cutoff it cannot see.
 *
 * A real turn made the cost concrete:
 *
 *   user: is meerut a metro city
 *   SOHAM: "No, Meerut is not a metro city. It is classified as a Tier-2 city…"
 *          — no tools, no sources, 1.2 s, pure model recall.
 *
 * The answer may even be right, but nothing checked it, and the user has no way
 * to know that. So the decision "must this be sourced?" is made here, in code:
 * deterministic, testable, and identical on every provider — including the ones
 * whose models cannot emit tool calls at all, where the model-planner is the
 * only path to tool use and therefore the only thing standing between a user and
 * an invented statistic.
 *
 * This module only *adds* evidence tools. It never removes a tool the model
 * asked for, and it never touches the deterministic media paths (chart, image,
 * playback) — those produce artifacts, not claims.
 */

import type { SohamToolName } from '../tools/agent-tools';
import { stripInjectedContext } from '../utils/clean-message';

/** Why the policy decided evidence was needed. Logged, never shown raw. */
export type EvidenceReason =
  | 'time-sensitive'
  | 'ranking-or-comparison'
  | 'world-quantity'
  | 'administrative-status'
  | 'claim-verification';

export interface EvidenceStep {
  tool: SohamToolName;
  query: string;
  why: string;
}

export interface EvidenceAssessment {
  required: boolean;
  reasons: EvidenceReason[];
  /** Ordered, deduped, already capped. Empty when nothing is required. */
  steps: EvidenceStep[];
}

/** Tools that fetch the outside world. A plan holding any of them is sourced. */
export const EVIDENCE_TOOL_NAMES: ReadonlySet<SohamToolName> = new Set<SohamToolName>([
  'web_search',
  'web_read',
  'wikipedia',
  'news_search',
  'weather_search',
  'sports_search',
  'finance_search',
  'fact_check',
]);

/** Steps that produce an artifact from data rather than asserting a claim. */
const ARTIFACT_TOOL_NAMES: ReadonlySet<SohamToolName> = new Set<SohamToolName>([
  'chart',
  'image_generate',
  'play_video',
]);

/**
 * Nouns whose value is a real-world measurement: it changes, it is published by
 * someone, and a model reciting it from memory is reciting a snapshot.
 */
const WORLD_DATA_NOUNS = [
  'population', 'populous', 'gdp', 'economy size', 'literacy rate', 'unemployment rate',
  'inflation rate', 'per capita', 'population density', 'sex ratio', 'hdi', 'market cap',
  'revenue', 'budget', 'districts', 'tehsils', 'constituencies', 'seats', 'subscribers',
  'sales', 'profit', 'exports', 'imports', 'crime rate', 'air quality',
];

/**
 * Administrative and legal classifications. These look like "general knowledge"
 * to a model — and are exactly the kind of fact that is reclassified, renamed or
 * upgraded without anyone announcing it.
 */
/*
 * Classifications that get reclassified without an announcement: a town becomes
 * a municipal corporation, a district is split, a scheme is notified, a tier
 * label moves. Everyday nouns ("city", "capital", "state") are deliberately NOT
 * here — they would turn every geography question into a search.
 */
const CLASSIFICATION_WORDS =
  'metro|metropolitan|municipal(?:ity| corporation)?|union territory|tier[-\\s]?[123]|smart city|mega ?city|notified area|census town|scheduled area|district|tehsil';
const REGULATORY_WORDS = 'recognised|recognized|accredited|licensed|legal|illegal|banned|official|mandatory|required by law';

/** Freshness markers: the answer is a moving target. */
const TIME_MARKERS =
  /\b(?:latest|current(?:ly)?|right now|as of|today|tonight|yesterday|tomorrow|this (?:year|month|week)|last (?:year|month|week)|recent(?:ly)?|new(?:est)?|breaking|live|nowadays|at present|these days)\b/i;

/** A year that is "now or near now" — 2024 onwards, at the time of writing. */
const RECENT_YEAR = /\b20(?:2[4-9]|3\d)\b/;

/** Topics with a dedicated tool, so the policy asks for the right one. */
const DOMAIN_ROUTES: Array<{ tool: SohamToolName; pattern: RegExp; reason: EvidenceReason }> = [
  { tool: 'weather_search', pattern: /\b(?:weather|forecast|temperature|rain(?:fall)?|humidity|aqi|air quality)\b/i, reason: 'time-sensitive' },
  { tool: 'sports_search', pattern: /\b(?:ipl|cricket|football|soccer|olympic|world cup|test match|odi|t20|premier league|serie a|scorecard|wicket|innings|fixture)\b|\bthe score\b/i, reason: 'time-sensitive' },
  { tool: 'finance_search', pattern: /\b(?:stock|share price|nifty|sensex|bitcoin|btc|ethereum|eth|crypto|forex|usd\/inr|exchange rate|gold rate|silver rate|mutual fund|ipo)\b/i, reason: 'time-sensitive' },
  { tool: 'news_search', pattern: /\b(?:news|headline|breaking|what happened|election result)\b/i, reason: 'time-sensitive' },
];

/**
 * Requests that must never trigger a search: they are creative, mathematical,
 * code, or about the conversation itself. Checked first, so "compare two lists
 * in python" is a coding question and not a research request.
 */
const NO_EVIDENCE_PATTERNS: RegExp[] = [
  // Code and tooling
  /\b(?:python|javascript|typescript|java|c\+\+|c#|rust|golang|php|ruby|sql|regex|css|html|react|next\.js|node|npm|bash|git|docker|kubernetes)\b/i,
  /\b(?:function|code|coding|script|compile|compiler|stack ?trace|exception|debug|refactor|algorithm|complexity|api endpoint|class|method|variable|syntax)\b/i,
  /```/,
  // Creative writing
  /\b(?:write|compose|draft|make me|give me)\b[^.]{0,40}\b(?:poem|story|essay|letter|email|song|lyrics|rap|joke|pun|riddle|script|speech)\b/i,
  // Explanation / teaching / opinion
  /\b(?:explain|why does|how does|what is the difference|pros and cons|opinion|should i|advice|teach me|help me understand)\b/i,
  // Self-reference
  /\b(?:who (?:made|built|created|trained) you|your (?:model|architecture|weights)|what can you do)\b/i,
  // Pure arithmetic: nothing but numbers, operators, brackets and "="
  /^[\s\d+\-*/^().=]+$/,
  // Pasted material to work on, not a question about the world
  /\b(?:summarize|summarise|proofread|rewrite|translate|fix my|fix this|improve this)\b/i,
  // Advice lists: "top 3 ways to …" is not a ranking of real entities
  /\b(?:ways to|tips (?:for|to)|ideas for|suggest|recommend|brainstorm)\b/i,
];

/*
 * Compiled once at module load, not per request: every chat message runs this
 * policy, and building thirty RegExp objects per turn is pure waste.
 */
const WORLD_DATA_RE = new RegExp(`\\b(?:${WORLD_DATA_NOUNS.join('|')})\\b`, 'i');
const CLASSIFICATION_RE = new RegExp(
  `\\b(?:is|are|was|were)\\b[^?.]{1,40}\\b(?:a|an)\\b[^?.]{0,25}\\b(?:${CLASSIFICATION_WORDS})\\b`,
  'i',
);
const REGULATORY_RE = new RegExp(
  `\\b(?:is|are|was|were|does|do|did)\\b[^?.]{1,60}\\b(?:${REGULATORY_WORDS})\\b`,
  'i',
);

function normalize(message: string): string {
  return stripInjectedContext(message ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A short message with no substance ("hi", "thanks", "ok") needs nothing. */
function isPleasantry(message: string): boolean {
  const words = message.split(' ').filter(Boolean);
  if (words.length > 4) return false;
  return /^(?:hi+|hey+|hello+|yo|sup|namaste|good (?:morning|afternoon|evening|night)|thanks?|thank you|ok(?:ay)?|cool|nice|great|bye|goodbye|see ya|lol|haha)[\s!.?]*$/i.test(
    message,
  );
}

/**
 * Should this message be answered from evidence rather than recall?
 *
 * Deliberately conservative in the *negative* direction: a false positive costs
 * one search, a false negative ships an unchecked claim as fact.
 */
export function assessEvidenceNeed(message: string): EvidenceAssessment {
  const text = normalize(message);
  const none: EvidenceAssessment = { required: false, reasons: [], steps: [] };

  if (!text || text.length < 3) return none;
  if (isPleasantry(text)) return none;
  if (NO_EVIDENCE_PATTERNS.some(pattern => pattern.test(text))) return none;

  const lower = text.toLowerCase();
  const reasons = new Set<EvidenceReason>();

  // ── Time-sensitive: the answer is a moving target ──────────────────────────
  if (TIME_MARKERS.test(lower) || RECENT_YEAR.test(lower)) reasons.add('time-sensitive');

  // ── Domain tool with a live source ────────────────────────────────────────
  let domainTool: SohamToolName | undefined;
  for (const route of DOMAIN_ROUTES) {
    if (route.pattern.test(lower)) {
      domainTool = route.tool;
      reasons.add(route.reason);
      break;
    }
  }

  // ── Rankings, comparisons and "top N" over real entities ──────────────────
  if (
    /\b(?:compare|comparison|versus|vs)\b/i.test(lower) ||
    /\b(?:top|largest|biggest|highest|lowest|most|least|best|worst)\b[^?.]{0,40}\b\d+\b/i.test(lower) ||
    /\b(?:top|largest|biggest|highest|lowest|most|least)\b[^?.]{0,40}\b(?:cities|countries|states|districts|companies|players|cars|brands|economies|populated)\b/i.test(lower)
  ) {
    reasons.add('ranking-or-comparison');
  }

  // ── Quantities about the world ────────────────────────────────────────────
  if (
    WORLD_DATA_RE.test(lower) ||
    /\bhow (?:many|much)\b[^?.]{0,60}\b(?:people|persons|citizens|residents|users|cities|states|districts|countries|villages|towns|employees|seats|votes|cases|deaths|species|languages|religions)\b/i.test(
      lower,
    )
  ) {
    reasons.add('world-quantity');
  }

  // ── Administrative / legal status ─────────────────────────────────────────
  /*
   * "is meerut a metro city" is the shape this rule exists for: a named entity,
   * an article, and a classification. The article is required on purpose —
   * without it, "what is the district of …" and "is the city …" would match
   * every geography question.
   */
  if (
    CLASSIFICATION_RE.test(lower) ||
    REGULATORY_RE.test(lower) ||
    /\bstatus of\b/i.test(lower) ||
    /\b(?:is|was)\b[^?.]{0,60}\b(?:really|actually|officially|still)\b/i.test(lower)
  ) {
    reasons.add('administrative-status');
  }

  // ── Who currently holds an office / runs a thing ──────────────────────────
  /*
   * Office holders are the single most common stale-recall trap: the model's
   * snapshot says one name, the world says another, and neither the answer nor
   * the user has any way to tell.
   */
  if (
    /\b(?:who is|who's|who are)\b/i.test(lower) &&
    /\b(?:prime minister|president|chief minister|governor|mayor|ceo|chairman|head of state|home minister|finance minister)\b/i.test(lower)
  ) {
    reasons.add('time-sensitive');
  }

  // ── "Is it true that …" / fact-check ──────────────────────────────────────
  if (/\b(?:is it true|fact[- ]?check|verify|debunk|did .{0,40}(?:really|actually))\b/i.test(lower)) {
    reasons.add('claim-verification');
  }

  if (reasons.size === 0) return none;

  /*
   * One tool is enough. A domain tool wins when the message names one (a
   * weather question wants the weather API, not a generic search); otherwise
   * `web_search`, which already reads the pages it finds. A verification
   * request gets `fact_check`, which returns a verdict rather than a reading
   * list — but only when nothing more specific applies.
   */
  const reasonList = [...reasons];
  const tool: SohamToolName =
    domainTool ??
    (reasonList.length === 1 && reasonList[0] === 'claim-verification' ? 'fact_check' : 'web_search');

  return {
    required: true,
    reasons: reasonList,
    steps: [
      {
        tool,
        query: text.slice(0, 300),
        why: `evidence-policy: ${reasonList.join('+')}`,
      },
    ],
  };
}

/** Minimal shape the policy needs — keeps this module free of plan ownership. */
export interface PlannableStep {
  tool: SohamToolName;
  query: string;
  why?: string;
}

export interface PlannablePlan {
  tools: PlannableStep[];
}

export interface PolicyResult<T extends PlannablePlan> {
  plan: T;
  /** Tool names the policy contributed. Empty when it changed nothing. */
  added: SohamToolName[];
  skipped?: 'not-required' | 'already-sourced' | 'artifact-only' | 'full' | 'disabled';
}

/**
 * Add the evidence step a plan is missing.
 *
 * Untouched when:
 *   • the policy decided nothing is needed;
 *   • the plan already fetches the outside world (the model's query is better
 *     than ours — it had the conversation);
 *   • every step is an artifact (chart/image/play), because those paths are
 *     deterministic and short-circuit before synthesis. Turning them into
 *     research would silently replace a chart with a paragraph.
 */
export function applyEvidencePolicy<T extends PlannablePlan>(
  plan: T,
  assessment: EvidenceAssessment,
  opts: { limit?: number } = {},
): PolicyResult<T> {
  if (!assessment.required || assessment.steps.length === 0) {
    return { plan, added: [], skipped: 'not-required' };
  }
  if (plan.tools.length > 0 && plan.tools.every(step => ARTIFACT_TOOL_NAMES.has(step.tool))) {
    return { plan, added: [], skipped: 'artifact-only' };
  }
  if (plan.tools.some(step => EVIDENCE_TOOL_NAMES.has(step.tool))) {
    return { plan, added: [], skipped: 'already-sourced' };
  }

  const limit = opts.limit ?? 6;
  const steps = assessment.steps.filter(
    step => !plan.tools.some(existing => existing.tool === step.tool),
  );
  if (steps.length === 0) return { plan, added: [], skipped: 'already-sourced' };

  /*
   * Evidence first, artefacts last, and the cap is spent on whatever is left
   * in the middle.
   *
   * Artefacts are never trimmed: a chart or an image the user asked for is the
   * visible deliverable, and the executor trims a plan from the front — so if
   * anything has to go, it is a redundant research step, not the picture.
   */
  const media = plan.tools.filter(step => ARTIFACT_TOOL_NAMES.has(step.tool));
  const rest = plan.tools.filter(step => !ARTIFACT_TOOL_NAMES.has(step.tool));
  const room = limit - steps.length - media.length;
  if (room < 0) {
    // A full plan of artefacts cannot take an evidence step without the
    // executor's cap dropping the artefact. Leave the plan exactly as it is.
    return { plan, added: [], skipped: 'full' };
  }
  const merged = [...steps, ...rest.slice(0, room), ...media];

  return { plan: { ...plan, tools: merged }, added: steps.map(step => step.tool) };
}

/** Ops kill-switch, mirroring `SOHAM_AGENT_DISABLED`. */
export function isEvidencePolicyDisabled(): boolean {
  return process.env.SOHAM_EVIDENCE_POLICY_DISABLED === '1';
}
