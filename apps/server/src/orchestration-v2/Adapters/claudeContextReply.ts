import type { SDKContextUsage } from "@anthropic-ai/claude-agent-sdk";
import { formatPercent, formatTokens } from "@t3tools/shared/usageFormat";

const SECTION = /^(?=### )/m;

// In this order, neighbors stay apart for color-blind readers.
const USED_FILLS = ["#338ced", "#16a34a", "#a25be0", "#e5484d", "#cc9200", "#9a5a20", "#f0731f"];
// Translucent, so they read on light and dark themes.
const REST_FILLS = { free: "#80808026", buffer: "#80808080" };

/**
 * Claude Code answers `/context` with a category table, then one table row per MCP tool, memory
 * file, agent and skill. The categories become a bar with its legend, and every table starts
 * collapsed with its rows as sent.
 */
export function claudeContextReply(text: string, usage: SDKContextUsage): string {
  const [totals = "", ...tables] = text.split(SECTION);
  return [totals, windowDiagram(usage), ...tables.map(collapsedTable)].join("");
}

/**
 * One Mermaid diagram: a bar with a block per category, as wide as its share of the window, over a
 * legend with two entries per row. It is some 6600 units wide and scales down to the chat, where
 * its sizes end up nine times smaller.
 */
function windowDiagram({ categories, raw_max_tokens }: SDKContextUsage): string {
  const rows = categories.filter(({ tokens }) => tokens > 0);
  const segments = (["used", "free", "buffer"] as const).flatMap((kind) =>
    rows
      .filter((row) => row.kind === kind)
      .map(({ name, tokens }, index) => {
        const onDemand = rows.find((row) => row.name === `${name} (deferred)`);
        return {
          name: onDemand ? `${name} (+${formatTokens(onDemand.tokens)} on demand)` : name,
          tokens,
          fill: kind === "used" ? USED_FILLS[index % USED_FILLS.length] : REST_FILLS[kind],
        };
      }),
  );
  const total = segments.reduce((sum, { tokens }) => sum + tokens, 0);
  const spans = segments.map(({ tokens }) => Math.max(1, Math.round((tokens / total) * 120)));
  const nameLength = Math.max(33, ...segments.map(({ name }) => name.length));
  return [
    "```mermaid",
    '%%{init: {"block": {"padding": 6}}}%%',
    "block-beta",
    "  columns 1",
    "  block:bar",
    `    columns ${spans.reduce((sum, span) => sum + span, 0)}`,
    ...spans.map((span, index) => `    s${index}("<br/><br/>"):${span}`),
    "  end",
    // The empty title leaves room under the bar.
    `  block:legend${label("")}`,
    "    columns 158",
    ...segments.map(({ name, tokens }, index) => {
      // In a diagram, the phone apps show "<" as "&lt;".
      const share = formatPercent(tokens / raw_max_tokens).replace("<", "≤");
      return [
        index % 2 === 0 ? "   " : "    space:6",
        `k${index}(["<br/>"]):2`,
        `n${index}${label(name.padEnd(nameLength))}:54`,
        `t${index}${label(formatTokens(tokens).padStart(5))}:9 space:2`,
        `p${index}${label(share.padStart(5))}:9`,
      ].join(" ");
    }),
    "  end",
    // `--_fm` is the renderer's monospace font, and the phone apps set theirs through it. At this
    // size the longest name fits its 54 columns.
    `  classDef default fill:none,stroke:none,color:var(--pele-muted),font-family:var(--_fm),font-size:${Math.floor(3465 / nameLength)}px`,
    "  style legend font-size:28px",
    ...segments.flatMap(({ fill }, index) => [
      `  style s${index} fill:${fill},font-size:16px`,
      `  style k${index} fill:${fill},font-size:18px,rx:16`,
      `  style t${index} color:var(--pele-fg)`,
    ]),
    "```\n\n",
  ].join("\n");
}

/**
 * Mermaid trims and centers a label. Zero-width spaces keep its padding, so labels of one length
 * line up in a monospace font.
 */
function label(text: string): string {
  return `["\u200b${text.replaceAll(" ", "\u00a0")}\u200b"]`;
}

/** The heading also stays inside: a client that draws no folds skips the tags and their title. */
function collapsedTable(section: string): string {
  const [heading = "", ...body] = section.trimEnd().split("\n");
  const rows = body.filter((line) => line.startsWith("|")).length - 2;
  const title = heading.replace("### ", "") + (rows > 0 ? ` (${rows})` : "");
  return `<details>\n<summary>${title}</summary>\n\n${section.trimEnd()}\n\n</details>\n\n`;
}
