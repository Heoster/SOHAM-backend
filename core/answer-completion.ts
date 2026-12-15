/**
 * Answer completion — the deterministic tail of a reply.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * The chart pipeline produces three things: a title, the table of numbers it
 * plotted, and the SVG. When a chart is the whole request, `routes/chat-stream`
 * streams title + table + image itself and never asks a model — deterministic
 * and complete.
 *
 * When the chart is part of a MULTIPLE-tool request ("compare the population of
 * the 5 largest Indian cities in a table and draw a chart of it"), the plan runs
 * inline and the reply is synthesized by whatever model the router picked. That
 * model receives the SVG path only as an event; the table lives in the tool
 * result. A real exported turn shows the failure:
 *
 *   agentTools: ["web_search","chart"], imageProvider: "soham-chart",
 *   4 web sources attached … content: "Population of India's Largest Cities"
 *
 * Every ingredient was correct; the answer was a title with no body. The user
 * asked for a table and got a heading, the image arrived with no numbers next
 * to it, and nothing in the system noticed because "the model returned text" is
 * all anyone checked.
 *
 * So the table is no longer left to the model. After the answer streams, if a
 * chart was drawn and the reply does not already carry a table, the table is
 * appended from the tool result — verbatim, deduped, never invented. The model
 * keeps the prose; the data is guaranteed.
 */

/** The shape `flows/chart.ts` returns inside a `chart` tool result. */
export interface ChartArtifact {
  title?: string;
  tableMarkdown?: string;
  imageDataUri?: string;
  note?: string;
}

/** Minimal structural view of a tool result — keeps this module dependency-free. */
export interface ToolResultLike {
  tool?: string;
  ok?: boolean;
  output?: string;
  chart?: unknown;
}

export interface CompletionResult {
  text: string;
  /** True when text was changed — callers stream the suffix to the client. */
  appended: boolean;
}

function asChart(value: unknown): ChartArtifact | null {
  if (!value || typeof value !== 'object') return null;
  const chart = value as ChartArtifact;
  if (typeof chart.tableMarkdown !== 'string' || chart.tableMarkdown.trim().length === 0) return null;
  return chart;
}

/** The first chart artifact in a tool-result list, if any. */
export function findChartArtifact(results: ReadonlyArray<ToolResultLike> | undefined | null): ChartArtifact | null {
  if (!Array.isArray(results)) return null;
  for (const result of results) {
    const chart = asChart(result?.chart);
    if (chart) return chart;
  }
  return null;
}

/**
 * Does this text already contain a markdown table?
 *
 * A table needs a header line and a delimiter row (`|---|:--:|`) — a lone pipe
 * character or a sentence with "|" in it (code, a shell pipeline) is not a
 * table, and must not be enough to skip the real one.
 */
export function hasMarkdownTable(text: string): boolean {
  if (!text || !text.includes('|')) return false;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length - 1; i += 1) {
    const header = lines[i].trim();
    const delimiter = lines[i + 1]?.trim() ?? '';
    if (!header.startsWith('|') || header.split('|').length < 3) continue;
    if (!delimiter.startsWith('|')) continue;
    if (/^\|[\s:|-]+\|$/.test(delimiter) && delimiter.includes('-')) return true;
  }
  return false;
}

/** Case/space-insensitive containment, for "is the title already there?". */
function mentions(haystack: string, needle: string | undefined): boolean {
  if (!needle) return false;
  const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const hay = norm(haystack);
  const pin = norm(needle);
  if (!pin) return false;
  if (hay.includes(pin)) return true;
  // A long title may be split by the model ("Population of India's Largest
  // Cities" vs "India's largest cities, by population") — fall back to whether
  // most of its words appear.
  const words = pin.split(' ').filter(word => word.length > 3);
  if (words.length < 3) return false;
  const hits = words.filter(word => hay.includes(word)).length;
  return hits / words.length >= 0.8;
}

/** Does the reply already quote the table's numbers? */
function quotesTableRows(answer: string, tableMarkdown: string): boolean {
  const rows = tableMarkdown
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('|') && !/^\|[\s:|-]+\|$/.test(line))
    .slice(1) // drop the header row
    .map(line => line.split('|').map(cell => cell.trim()).filter(Boolean));
  if (rows.length === 0) return false;
  const answerDigits = answer.replace(/[,\s]/g, '');
  const found = rows.filter(cells => cells.some(cell => /[\d]/.test(cell) && answerDigits.includes(cell.replace(/[,\s]/g, ''))));
  // Half the plotted values present means the model did report the data.
  return found.length * 2 >= rows.length;
}

/**
 * Ensure a reply about a drawn chart actually shows the plotted numbers.
 *
 * Untouched when:
 *   • no chart was drawn;
 *   • the reply already has a markdown table;
 *   • the reply already quotes the chart's values (a prose listing is a body).
 */
export function completeAnswerWithChart(
  answer: string,
  results: ReadonlyArray<ToolResultLike> | undefined | null,
): CompletionResult {
  const chart = findChartArtifact(results);
  if (!chart) return { text: answer, appended: false };

  const text = (answer ?? '').trim();
  if (hasMarkdownTable(text) || quotesTableRows(text, chart.tableMarkdown as string)) {
    return { text: answer, appended: false };
  }

  const parts: string[] = [];
  if (chart.title && !mentions(text, chart.title)) parts.push(`**${chart.title}**`);
  parts.push((chart.tableMarkdown as string).trim());
  if (chart.note) parts.push(`_${chart.note}_`);

  const addition = parts.join('\n\n');
  // An empty answer becomes the table itself — never a bare "here's your chart".
  const separator = text.length > 0 ? '\n\n' : '';
  return { text: `${text}${separator}${addition}`, appended: true };
}

/** The exact suffix `completeAnswerWithChart` added, for streaming it. */
export function chartCompletionSuffix(original: string, completed: string): string {
  if (!completed.startsWith(original)) return completed;
  return completed.slice(original.length);
}
