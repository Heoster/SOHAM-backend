/**
 * News digest — the structured headlines behind a news answer.
 *
 * A news reply is a summary; the things a reader actually wants next are the
 * headline cards: what, who published it, how long ago, and the link. The
 * pipeline already has all of it — `news_search` ranks and packs dated articles
 * — but only the text and two bare `{title, url}` sources reached the client,
 * so the UI could do no better than an unformatted list of links.
 *
 * This module turns the tool results of a turn into one small, renderable
 * payload. It is deliberately data-only and deterministic: no summarizing, no
 * ranking beyond what the news tool already did, no invented publication dates.
 * An article with no known date keeps `publishedAt` undefined rather than
 * pretending it is from today — the same rule the evidence packer states.
 */

import type { SohamToolResult } from '../tools/agent-tools';

export interface NewsDigestItem {
  title: string;
  url: string;
  /** Publication hostname without `www.`, e.g. `indiatoday.in`. */
  publisher: string;
  /** Publication time in epoch ms, when the provider gave one. */
  publishedAt?: number;
}

export interface NewsDigest {
  /** The query the headlines were found for. */
  query: string;
  /** When this digest was built (ISO), so the UI can age it honestly. */
  fetchedAt: string;
  items: NewsDigestItem[];
}

/** Client renders at most this many; kept in sync with `MAX_NEWS_ITEMS`. */
export const MAX_NEWS_ITEMS = 6;

/** Tools whose structured articles may be shown as headline cards. */
const NEWS_SOURCE_TOOLS: ReadonlyArray<SohamToolResult['tool']> = [
  'news_search',
  'web_search',
  'web_read',
  'sports_search',
  'finance_search',
];

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

/** A publication time in epoch ms, or undefined when absent/implausible. */
function readTime(value: unknown, now: number): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const time = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(time)) return undefined;
  // A future timestamp is a provider bug, not evidence.
  if (time > now + 60 * 60_000) return undefined;
  // Anything before 2000 is a parse artefact (e.g. "01/01" landing in 1970).
  if (time < Date.UTC(2000, 0, 1)) return undefined;
  return time;
}

/**
 * Build the digest from this turn's tool results.
 *
 * Returns null when the turn produced no dated headlines at all — the caller
 * then emits nothing and the UI shows the ordinary sources list, rather than an
 * empty "News" panel.
 */
export function buildNewsDigest(
  results: ReadonlyArray<SohamToolResult> | undefined | null,
  opts: { limit?: number; now?: number } = {},
): NewsDigest | null {
  if (!Array.isArray(results) || results.length === 0) return null;

  const now = opts.now ?? Date.now();
  const limit = Math.min(opts.limit ?? MAX_NEWS_ITEMS, MAX_NEWS_ITEMS);
  const seen = new Set<string>();
  const items: NewsDigestItem[] = [];
  let query = '';

  // News results first: a turn that ran both `news_search` and `web_search`
  // should lead with the headlines, not with whatever the web search happened
  // to return. Order inside each group is the order the tools already ranked.
  const ordered = [...results].sort((a, b) => {
    const rank = (tool: SohamToolResult['tool']) => NEWS_SOURCE_TOOLS.indexOf(tool);
    return rank(a.tool) - rank(b.tool);
  });

  for (const result of ordered) {
    if (!result || !NEWS_SOURCE_TOOLS.includes(result.tool)) continue;
    if (!query && typeof result.query === 'string') query = result.query;

    /*
     * `articles` is the structured form (news_search). Older tool results only
     * carry `sources` — those still make usable cards, just without a time.
     */
    const candidates: Array<{ title?: string; url?: string; publishedAt?: unknown; publisher?: string }> = [];
    if (Array.isArray(result.articles)) candidates.push(...result.articles);
    if (Array.isArray(result.sources)) candidates.push(...result.sources);

    for (const candidate of candidates) {
      const url = typeof candidate?.url === 'string' ? candidate.url.trim() : '';
      if (!url || !isHttpUrl(url)) continue;

      const key = url.replace(/\/+$/, '').toLowerCase();
      if (seen.has(key)) continue;

      const publisher = (typeof candidate.publisher === 'string' && candidate.publisher.trim()) || hostOf(url);
      const title = (typeof candidate.title === 'string' && candidate.title.trim()) || publisher || url;
      if (!title) continue;

      seen.add(key);
      const publishedAt = readTime(candidate.publishedAt, now);
      items.push({
        title: title.slice(0, 200),
        url,
        publisher: publisher.slice(0, 80),
        ...(publishedAt !== undefined ? { publishedAt } : {}),
      });
      if (items.length >= limit) break;
    }

    if (items.length >= limit) break;
  }

  if (items.length === 0) return null;

  // Newest first when dates exist; undated entries keep their tool order after
  // the dated ones, so the panel never looks shuffled for no reason.
  items.sort((a, b) => {
    if (a.publishedAt && b.publishedAt) return b.publishedAt - a.publishedAt;
    if (a.publishedAt) return -1;
    if (b.publishedAt) return 1;
    return 0;
  });

  return { query, fetchedAt: new Date(now).toISOString(), items };
}
