import {
  GITHUB_ALERT_MARKER,
  GITHUB_ALERT_MARKER_PREFIX,
} from "@t3tools/shared/markdownGithubAlerts";
import { ascendingRangeLookup, type MarkdownRange } from "@t3tools/shared/markdownRanges";

/** UTF-16 offsets for the UTF-8 byte offsets in Words' `data-sourcepos`, as apps/web's wordsHast. */
export function utf16Offsets(source: string): (byte: number) => number {
  if (!/[^\x00-\x7f]/.test(source)) return (byte) => byte;
  const offsets: number[] = [];
  for (let index = 0; index < source.length; index++) {
    const code = source.codePointAt(index) ?? 0;
    const bytes = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    for (let byte = 0; byte < bytes; byte++) offsets.push(index);
    if (code >= 0x10000) index++;
  }
  offsets.push(source.length);
  return (byte) => offsets[byte] ?? source.length;
}

/** Words' HTML for some Markdown, with `data-sourcepos` on its code blocks and formulas. */
export type RenderWords = (markdown: string) => string;

const INSIGHT_OPENING = /^( {0,3})(`?)★ Insight[ \t]+─{3,}\2[ \t]*$/u;
const INSIGHT_CLOSING = /^( {0,3})(`?)─{3,}\2[ \t]*$/u;
const SOURCEPOS = / data-sourcepos="(\d+)-(\d+)"/g;
const QUOTE_START = /<blockquote[^>]*>\n?<p[^>]*>$/;

export interface InsightSource {
  /** Words' HTML for the message with each insight block written as a quote. */
  readonly html: string;
  readonly marker: RegExp;
  /** The UTF-16 offset in the message for a `data-sourcepos` byte in the rewritten source. */
  readonly toOriginal: (byte: number) => number;
}

/**
 * apps/web's insightSource (remarkAssistantInsights): a `★ Insight ───` line opens a quoted
 * insight block, which a `───` line at the same indentation closes; the end of the text closes one
 * that never does. Lines in code neither open nor close one, and an opening Words does not read
 * as a quote's first line, as in an HTML block or a quote's lazy line, stays text.
 */
export function insightSource(text: string, render: RenderWords): InsightSource | null {
  if (!text.includes("★ Insight")) return null;
  const textOffset = utf16Offsets(text);
  const code = [...render(text).matchAll(/<pre[^>]* data-sourcepos="(\d+)-(\d+)"/g)]
    .map((match): MarkdownRange => [textOffset(Number(match[1])), textOffset(Number(match[2]))])
    // Footnotes are the last elements, wherever the message defines them.
    .sort((a, b) => a[0] - b[0]);
  const nonce = Math.random().toString(36).slice(2);
  const marker = new RegExp(String.raw`^\[!T3-INSIGHT-${nonce}-(\d+)\](?:\r?\n)?`);
  const anywhere = new RegExp(String.raw`\[!T3-INSIGHT-${nonce}-(\d+)\]`, "g");
  const lines = text.split(/(?<=\n)|(?<=\r)(?!\n)/u);
  const skipped = new Set<number>();
  for (;;) {
    const unopened = new Set<number>();
    const offsets: Array<{ original: number; source: number; length: number; delta: number }> = [];
    let original = 0;
    let rewritten = 0;
    let opened = 0;
    let indent: string | undefined;
    const isCode = ascendingRangeLookup(code);
    const source = lines
      .map((line, lineIndex) => {
        const value = line.replace(/[\r\n]+$/u, "");
        const ending = line.slice(value.length);
        const inCode = isCode(original);
        let output = line;
        if (indent === undefined) {
          const opening = inCode
            ? null
            : INSIGHT_OPENING.exec(lineIndex === 0 ? value.replace(/^﻿/u, "") : value);
          if (opening && !skipped.has(lineIndex)) {
            indent = opening[1] ?? "";
            opened++;
            unopened.add(lineIndex);
            output = `> [!T3-INSIGHT-${nonce}-${lineIndex}]${ending}`;
          }
        } else {
          const closing = inCode ? null : INSIGHT_CLOSING.exec(value);
          if (closing && closing[1] === indent) {
            indent = undefined;
            output = ending;
          } else output = `> ${line}`;
        }
        offsets.push({
          original,
          source: rewritten,
          length: line.length,
          delta: output.length - line.length,
        });
        original += line.length;
        rewritten += output.length;
        return output;
      })
      .join("");
    if (opened === 0) return null;
    const html = render(source);
    let stranded = false;
    for (const found of html.matchAll(anywhere)) {
      const lineIndex = Number(found[1]);
      if (QUOTE_START.test(html.slice(Math.max(0, found.index - 200), found.index))) {
        unopened.delete(lineIndex);
      } else {
        skipped.add(lineIndex);
        stranded = true;
      }
    }
    // A marker the parser dropped, as in an HTML comment, opened no quote.
    for (const lineIndex of unopened) skipped.add(lineIndex);
    if (stranded || unopened.size > 0) continue;
    const sourceOffset = utf16Offsets(source);
    return {
      html,
      marker,
      toOriginal: (byte) => {
        const offset = sourceOffset(byte);
        let low = 0;
        let high = offsets.length - 1;
        while (low < high) {
          const mid = (low + high + 1) >>> 1;
          if ((offsets[mid]?.source ?? 0) <= offset) low = mid;
          else high = mid - 1;
        }
        const line = offsets[low];
        if (line === undefined) return offset;
        return (
          line.original + Math.min(Math.max(offset - line.source - line.delta, 0), line.length)
        );
      },
    };
  }
}

const RAW_BREAK = "<br data-t3-raw-br />";
const ALERT_QUOTE =
  /(<blockquote)([^>]*>\n?)(<p[^>]*>)([^<]*)(<\/p>\n?|<br \/>\n|<br data-t3-raw-br \/>\n)?/g;

const WRITTEN_ALERT_MARKER = /(?<!\\)\[!(?=(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\])/gi;

/**
 * `markBlockquoteAlerts`' escape probe, as apps/web: it respells each marker written as is and
 * keeps the block structure, so a quote still showing a marker got it from an escape.
 */
export function escapedAlertProbeSource(source: string): string {
  return source.replace(WRITTEN_ALERT_MARKER, "[\uE000");
}

/**
 * The source to render as `markBlockquoteAlerts`' probe: Words writes a raw `<br />` before a
 * newline just as it writes a Markdown hard break, so the probe renders raw ones apart.
 */
export function rawBreakProbeSource(source: string): string | null {
  return source.includes("[!") && source.includes("<br />")
    ? source.replaceAll("<br />", RAW_BREAK)
    : null;
}

/**
 * remarkGithubAlerts and insight blocks: a quote opening with `[!NOTE]` or an insight marker gets
 * `data-alert`, unless more follows on the marker's line without a hard break or the marker was
 * escaped. `probe` renders `rawBreakProbeSource`; `escapeProbe`, `escapedAlertProbeSource`.
 */
export function markBlockquoteAlerts(
  html: string,
  insightMarker: RegExp | null,
  probe: string | null = null,
  escapeProbe: (() => string) | null = null,
): string {
  if (!html.includes("<blockquote")) return html;
  const rawBreaks =
    probe === null ? null : [...probe.matchAll(ALERT_QUOTE)].map(([, , , , , end]) => end);
  let escaped: ReadonlyArray<boolean> | null = null;
  const escapedAt = (at: number) => {
    if (escapeProbe === null) return false;
    escaped ??= [...escapeProbe().matchAll(ALERT_QUOTE)].map(([, , , , text = ""]) =>
      GITHUB_ALERT_MARKER_PREFIX.test(text),
    );
    return escaped[at] === true;
  };
  let index = 0;
  return html.replace(
    ALERT_QUOTE,
    (whole, open: string, rest: string, paragraph: string, text: string, end?: string) => {
      const at = index++;
      const hardBreak = end === "<br />\n" && (rawBreaks === null || rawBreaks[at] === "<br />\n");
      const close = end?.startsWith("</p>") ? end : undefined;
      const insight = insightMarker?.exec(text);
      const alert = GITHUB_ALERT_MARKER.exec(text);
      const match = insight
        ? ([insight[0], "insight"] as const)
        : alert && (/[\r\n]$/.test(alert[0]) || close !== undefined || hardBreak) && !escapedAt(at)
          ? ([alert[0], alert[1] ?? ""] as const)
          : null;
      if (match === null) return whole;
      const remaining = text.slice(match[0].length);
      const kept =
        remaining === "" && close !== undefined
          ? ""
          : remaining === "" && hardBreak && !insight
            ? paragraph
            : `${paragraph}${remaining}${end ?? ""}`;
      return `${open} data-alert="${match[1].toLowerCase()}"${rest}${kept}`;
    },
  );
}

// apps/web's rehypeSpeechOffsets blocks. Not `table`: each row is read as its own block.
const SPEECH_BLOCK = /<(p|li|h[1-6]|tr|pre)\b([^>]*?) data-sourcepos="(\d+)-(\d+)"/g;
const POSITIONED = /<([a-z][a-z0-9]*)\b[^>]*? data-sourcepos="(\d+)-(\d+)"/gi;

/**
 * Each read-aloud block's place in the message as `data-speech-start`/`data-speech-end`, which
 * read aloud matches its highlight to, as apps/web's wordsHast and rehypeSpeechOffsets. Raw HTML
 * can write its own `data-sourcepos`, so given `generated`, Words' HTML with raw HTML escaped, a
 * range claimed more often than Words generates it is trusted for none of its claimants.
 */
export function speechSourceOffsets(
  html: string,
  offsetOf: (byte: number) => number,
  generated: string | null,
): string {
  const key = (tag: string, start: string, end: string) =>
    `${tag.toLowerCase()}:${offsetOf(Number(start))}-${offsetOf(Number(end))}`;
  const count = (source: string) => {
    const counts = new Map<string, number>();
    for (const [, tag = "", start = "", end = ""] of source.matchAll(POSITIONED)) {
      const at = key(tag, start, end);
      counts.set(at, (counts.get(at) ?? 0) + 1);
    }
    return counts;
  };
  const trusted = generated === null ? null : count(generated);
  const claimed = trusted === null ? null : count(html);
  return html.replace(
    SPEECH_BLOCK,
    (match, tag: string, attributes: string, start: string, end: string) => {
      const at = key(tag, start, end);
      if (trusted !== null && (claimed?.get(at) ?? 0) > (trusted.get(at) ?? 0)) return match;
      return `<${tag}${attributes} data-speech-start="${offsetOf(Number(start))}" data-speech-end="${offsetOf(Number(end))}" data-sourcepos="${start}-${end}"`;
    },
  );
}

/**
 * Each formula's place in the message as `data-math-start`/`data-math-end`, which citations and
 * read aloud read; `offsetOf` maps a `data-sourcepos` byte to it. Other positions are dropped
 * unless `keepPositions`, as editable task lists read theirs.
 */
export function mathSourceOffsets(
  html: string,
  offsetOf: (byte: number) => number,
  keepPositions: boolean,
): string {
  const math = html.replace(
    /(<svg\b[^>]*?) data-sourcepos="(\d+)-(\d+)"/g,
    (_, open: string, start: string, end: string) =>
      `${open} data-math-start="${offsetOf(Number(start))}" data-math-end="${offsetOf(Number(end))}"`,
  );
  return keepPositions ? math : math.replace(SOURCEPOS, "");
}
