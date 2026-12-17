import assert from 'assert';
import { rankNewsEvidence, buildNewsEvidence } from '../tools/news-evidence';
import { buildNewsDigest, MAX_NEWS_ITEMS } from '../core/news-digest';
import type { SearchResult } from '../tools/search-engine';
import { executeAgentPlan } from '../core/soham-agent';
import { stripInjectedContext } from '../utils/clean-message';
import { shouldLearnPublicQA, hideUnsafePublicEntry } from '../memory/public-learning-policy';
import { autoLearnQAPair, triggerAutoLearn } from '../memory/rag-auto-learn';
import { getPineconeKnowledgeService } from '../memory/pinecone-knowledge-service';

const env = { ...process.env };
const now = Date.parse('2026-11-26T09:40:00Z');
const question = "What are today's top news headlines in India?";
const stableQuestion = 'What is photosynthesis?';
const stableAnswer = 'Photosynthesis converts light energy into chemical energy. Plants use carbon dioxide and water to produce sugars, releasing oxygen as a byproduct.';
const service = getPineconeKnowledgeService();
const store = service.storeKnowledge;
async function main() {
  const result = (title: string, url: string, publishedAt?: string): SearchResult => ({ title, url, publishedAt, snippet: 'A recent report with details about the event.', score: 1, source: 'mock' });
  const reports = [
    result('Trump discusses US healthcare', 'https://www.indiatoday.in/world/us-news/story/trump'),
    result('Congress march permission denied in Lucknow', 'https://www.timesnownews.com/india/congress', '2026-11-26T06:00:00Z'),
    result('India crop estimate revised', 'https://www.example.com/india-crops', '2026-11-24T00:00:00Z'),
    result('India Parliament debates bill', 'https://www.example.com/national/bill', '2026-11-26T07:00:00Z'),
  ];
  const ranked = rankNewsEvidence(reports, question, now);
  assert.equal(ranked.length, 2, 'exclude unrelated US lead and stale report');
  assert.match(ranked[0].title, /Parliament/);
  const evidence = buildNewsEvidence(question, reports, now);
  assert.ok(evidence.ok);
  assert.match(evidence.output, /Found 2/);
  assert.match(evidence.output, /Lucknow/);
  assert.equal(evidence.sources?.length, 2);
  assert.doesNotMatch(evidence.output, /Trump|crop/);
  const huge = Array.from({ length: 6 }, (_, i) => ({ ...result(`India headline ${i} ` + 'x'.repeat(1000), `https://example.com/story/${i}`), snippet: 'y'.repeat(20_000) }));
  const compact = buildNewsEvidence(question, huge, now);
  assert.ok(compact.output.length <= 2200, `headline pack too large: ${compact.output.length}`);
  const executed = await executeAgentPlan({ tools: [{ tool: 'news_search', query: question }], memoryExtract: false }, { history: [] }, { runners: { news_search: async () => compact } });
  for (let i = 1; i <= 6; i++) assert.ok(executed[0].output.includes(`[${i}]`), 'all selected headlines survive execution cap');
  assert.equal(executed[0].sources?.length, 6);
  assert.match(compact.output, /publication time unknown/);
  assert.equal(buildNewsEvidence(question, reports.slice(0, 1), now).ok, false);
  const polluted = `${question}USER_MEMORY\npref: short response\nSOHAM_CLOCK\nUTC now: 2026-11-26 Never guess it.`;
  assert.equal(stripInjectedContext(polluted), question);
  assert.equal(stripInjectedContext('Explain USER_MEMORY layout in my source file.'), 'Explain USER_MEMORY layout in my source file.');
  let writes = 0;
  service.storeKnowledge = async () => { writes++; return 'test'; };
  delete process.env.SOHAM_PUBLIC_AUTO_LEARN_ENABLED;
  await autoLearnQAPair(stableQuestion, stableAnswer, 'test');
  triggerAutoLearn({ userMessage: polluted, assistantMessage: stableAnswer, modelUsed: 'test', toolResults: [] });
  assert.equal(writes, 0, 'public publishing is disabled by default');
  process.env.SOHAM_PUBLIC_AUTO_LEARN_ENABLED = '1';
  await autoLearnQAPair(polluted, stableAnswer, 'test');
  await autoLearnQAPair(question, stableAnswer, 'test');
  await autoLearnQAPair(stableQuestion, "I couldn't fetch the data. " + stableAnswer, 'test');
  await autoLearnQAPair(stableQuestion, stableAnswer, 'test', true);
  assert.equal(writes, 0, 'private, transient, refusal and tool-derived QAs must not become FAQs');
  await autoLearnQAPair(stableQuestion, stableAnswer, 'test');
  assert.equal(writes, 0, 'incident quarantine cannot be bypassed by the legacy public-learning flag');
  assert.equal(shouldLearnPublicQA('What is my password?', stableAnswer), false);
  assert.equal(hideUnsafePublicEntry({ question: polluted, content: stableAnswer }), true);
  assert.equal(hideUnsafePublicEntry({ question, content: stableAnswer, source: 'soham-test' }), true);
  assert.equal(hideUnsafePublicEntry({ question: stableQuestion, content: stableAnswer, source: 'curated' }), false);
  // ── News digest: the structured payload the news widget renders ──────────
  assert.equal(buildNewsDigest(null), null, 'no tools → no news payload');
  assert.equal(buildNewsDigest([]), null, 'empty results → no news payload');

  const digest = buildNewsDigest([
    { tool: 'news_search', query: question, ok: true, output: 'x', articles: [
      { title: 'Parliament passes the bill', url: 'https://www.thehindu.com/news/bill', publishedAt: '2026-11-26T07:00:00Z' },
      { title: 'Crop estimate revised', url: 'https://indianexpress.com/article/crops', publishedAt: '2026-11-24T00:00:00Z' },
      { title: 'No date given', url: 'https://example.com/undated' },
    ] },
    { tool: 'web_search', query: question, ok: true, output: 'y', sources: [
      { title: 'Parliament passes the bill (mirror)', url: 'https://www.thehindu.com/news/bill/' },
    ], articles: [
      { title: 'Filler story', url: 'https://example.com/filler', publishedAt: '2099-01-01T00:00:00Z' },
    ] },
  ], { now });
  assert.ok(digest);
  assert.equal(digest.query, question);
  assert.equal(digest.items.length, 4, 'duplicate URL dropped, rest kept');
  assert.equal(digest.items[0].title, 'Parliament passes the bill', 'newest first');
  assert.equal(digest.items[0].publisher, 'thehindu.com', 'publisher from host');
  assert.equal(digest.items[2].publishedAt, undefined, 'an implausible future date is not trusted');
  assert.equal(digest.items.every(item => /^https?:\/\//.test(item.url)), true);
  assert.equal(Number.isFinite(digest.items[0].publishedAt), true);

  const capped = buildNewsDigest([
    { tool: 'news_search', query: 'q', ok: true, output: 'x', articles: Array.from({ length: 10 }, (_, i) => ({ title: `Headline ${i}`, url: `https://example.com/${i}` })) },
  ], { now });
  assert.equal(capped?.items.length, MAX_NEWS_ITEMS, 'digest capped');

  // A result whose sources are all junk produces nothing rather than broken cards.
  const junk = buildNewsDigest([
    { tool: 'news_search', query: 'q', ok: true, output: 'x', sources: [
      { title: 'Bad scheme', url: 'javascript:alert(1)' },
      { title: 'Bad port', url: 'not a url' },
    ] },
  ], { now });
  assert.equal(junk, null, 'non-http sources never become cards');

  // Tools that are not news producers are ignored even when they carry sources.
  const notNews = buildNewsDigest([
    { tool: 'translate', query: 'q', ok: true, output: 'x', sources: [{ title: 'nope', url: 'https://example.com/x' }] },
  ], { now });
  assert.equal(notNews, null, 'a translation is not a headline');

  console.log('News evidence packing, relevance, privacy, digest and public-learning checks passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => { process.env = env; service.storeKnowledge = store; });
