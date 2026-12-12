/**
 * Deterministic prose reshaper ported from andrewsoonqn/codeshape-open.
 * Lays out prose one idea per line with indented clauses and semantic token classes.
 */

const SUBORD = new Set(
  "because since although though while whereas unless until if when whenever which who whom whose where before after once".split(
    " ",
  ),
);
const COORD = new Set("and but or so yet nor".split(" "));
const ADVERB = new Set(
  "however therefore thus also instead otherwise meanwhile then still besides moreover furthermore anyway".split(
    " ",
  ),
);
const NEG = new Set(
  "not no never nor none nothing nobody nowhere cannot can't won't don't doesn't didn't isn't aren't wasn't weren't shouldn't wouldn't couldn't haven't hasn't hadn't without".split(
    " ",
  ),
);
const SOFT = new Set("that to of in on for with about from into by as than like".split(" "));
const ABBR =
  /(?:\b(?:e\.g|i\.e|etc|vs|mr|mrs|ms|dr|st|jr|sr|inc|ltd|co|approx|fig|no|vol|u\.s|a\.m|p\.m|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\.)$/i;

const DEFAULT_CODESHAPE_WIDTH = 56;

export type CodeshapeTokenClass = "k" | "ng" | "s" | "nu" | "ty" | "ac" | "c" | "p" | "u" | null;

export interface CodeshapeToken {
  readonly text: string;
  readonly cls: CodeshapeTokenClass;
}

export interface CodeshapeRow {
  readonly indent: number;
  readonly kind: "prose" | "comment";
  readonly plain: string;
  readonly tokens: ReadonlyArray<CodeshapeToken>;
}

export interface CodeshapeInlineStyle {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly code?: boolean;
  readonly strike?: boolean;
  readonly href?: string;
}

export interface CodeshapeInlineMark extends CodeshapeInlineStyle {
  readonly start: number;
  readonly end: number;
}

export interface CodeshapeStyledSpan {
  readonly text: string;
  readonly cls: CodeshapeTokenClass;
  readonly style: CodeshapeInlineStyle;
}

export interface CodeshapeStyledRow {
  readonly indent: number;
  readonly kind: "prose" | "comment";
  readonly plain: string;
  readonly spans: ReadonlyArray<CodeshapeStyledSpan>;
}

export interface HastLikeText {
  readonly type: "text";
  readonly value: string;
}

export interface HastLikeElement {
  readonly type: "element";
  readonly tagName: string;
  readonly properties?: Readonly<Record<string, unknown>> | undefined;
  readonly children: ReadonlyArray<HastLikeNode>;
}

export type HastLikeNode = HastLikeText | HastLikeElement | { readonly type: string };

/**
 * Extract normalized whitespace-collapsed text plus character-range inline marks
 * (bold, italic, inline code, strikethrough, external href) from a HAST element.
 */
export function extractHastInlineText(root: HastLikeElement): {
  readonly text: string;
  readonly marks: ReadonlyArray<CodeshapeInlineMark>;
} {
  let out = "";
  let pendingSpace = false;
  const marks: CodeshapeInlineMark[] = [];

  const hasAnyStyle = (s: CodeshapeInlineStyle): boolean =>
    Boolean(s.bold || s.italic || s.code || s.strike || s.href);

  const appendText = (raw: string, style: CodeshapeInlineStyle) => {
    const startWithPending = out.length;
    let piece = "";
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i] ?? "";
      if (/\s/.test(ch)) {
        if (out.length > 0 || piece.length > 0) pendingSpace = true;
      } else {
        if (pendingSpace) {
          if (piece.length === 0) {
            out += " ";
          } else {
            piece += " ";
          }
          pendingSpace = false;
        }
        piece += ch;
      }
    }
    if (piece.length === 0) return;
    const start = out.length;
    out += piece;
    const end = out.length;
    if (hasAnyStyle(style) && end > start && start >= startWithPending) {
      marks.push({ start, end, ...style });
    }
  };

  const visit = (node: HastLikeNode, style: CodeshapeInlineStyle) => {
    if (node.type === "text" && "value" in node && typeof node.value === "string") {
      appendText(node.value, style);
      return;
    }
    if (node.type !== "element" || !("tagName" in node) || !("children" in node)) return;
    const el = node as HastLikeElement;
    let nextStyle = style;
    if (el.tagName === "strong" || el.tagName === "b") {
      nextStyle = { ...style, bold: true };
    } else if (el.tagName === "em" || el.tagName === "i") {
      nextStyle = { ...style, italic: true };
    } else if (el.tagName === "code") {
      nextStyle = { ...style, code: true };
    } else if (el.tagName === "del" || el.tagName === "s") {
      nextStyle = { ...style, strike: true };
    } else if (el.tagName === "a") {
      const href = el.properties?.href;
      if (typeof href === "string" && /^https?:\/\//i.test(href)) {
        nextStyle = { ...style, href };
      }
    }
    for (const child of el.children) {
      visit(child, nextStyle);
    }
  };

  for (const child of root.children) {
    visit(child, {});
  }
  return { text: out, marks };
}

/**
 * Project inline markdown marks onto reshaped Codeshape rows by matching each
 * token forward along the normalized source text.
 */
export function applyInlineMarks(
  normalized: string,
  rows: ReadonlyArray<CodeshapeRow>,
  marks: ReadonlyArray<CodeshapeInlineMark>,
): CodeshapeStyledRow[] {
  if (marks.length === 0) {
    return rows.map((row) => ({
      indent: row.indent,
      kind: row.kind,
      plain: row.plain,
      spans: row.tokens.map((token) => ({ text: token.text, cls: token.cls, style: {} })),
    }));
  }

  let cursor = 0;

  const styleAt = (offset: number): CodeshapeInlineStyle => {
    let merged: CodeshapeInlineStyle = {};
    for (const mark of marks) {
      if (offset >= mark.start && offset < mark.end) {
        merged = {
          ...(merged.bold || mark.bold ? { bold: true } : {}),
          ...(merged.italic || mark.italic ? { italic: true } : {}),
          ...(merged.code || mark.code ? { code: true } : {}),
          ...(merged.strike || mark.strike ? { strike: true } : {}),
          ...(mark.href ? { href: mark.href } : merged.href ? { href: merged.href } : {}),
        };
      }
    }
    return merged;
  };

  return rows.map((row) => {
    const spans: CodeshapeStyledSpan[] = [];
    for (const token of row.tokens) {
      if (/^\s+$/.test(token.text)) {
        const wsStyle = cursor < normalized.length ? styleAt(cursor) : {};
        spans.push({ text: token.text, cls: token.cls, style: wsStyle });
        while (cursor < normalized.length && /\s/.test(normalized[cursor] ?? "")) {
          cursor += 1;
        }
        continue;
      }

      while (cursor < normalized.length && /\s/.test(normalized[cursor] ?? "")) {
        cursor += 1;
      }

      const found = normalized.indexOf(token.text, cursor);
      if (found < 0 || found - cursor > 12) {
        spans.push({ text: token.text, cls: token.cls, style: {} });
        continue;
      }

      const tokStart = found;
      const tokEnd = found + token.text.length;
      cursor = tokEnd;

      // Collect mark boundary points inside [tokStart, tokEnd)
      const cuts = new Set<number>([tokStart, tokEnd]);
      for (const mark of marks) {
        if (mark.start > tokStart && mark.start < tokEnd) cuts.add(mark.start);
        if (mark.end > tokStart && mark.end < tokEnd) cuts.add(mark.end);
      }
      const sortedCuts = [...cuts].sort((a, b) => a - b);
      for (let i = 0; i < sortedCuts.length - 1; i++) {
        const segStart = sortedCuts[i]!;
        const segEnd = sortedCuts[i + 1]!;
        if (segEnd <= segStart) continue;
        spans.push({
          text: normalized.slice(segStart, segEnd),
          cls: token.cls,
          style: styleAt(segStart),
        });
      }
    }
    // Merge adjacent inline-code spans on the same row so `posts.md` renders as one pill.
    const merged: CodeshapeStyledSpan[] = [];
    for (const span of spans) {
      const prev = merged[merged.length - 1];
      if (
        prev &&
        prev.style.code &&
        span.style.code &&
        prev.style.bold === span.style.bold &&
        prev.style.italic === span.style.italic &&
        prev.style.strike === span.style.strike &&
        prev.style.href === span.style.href
      ) {
        merged[merged.length - 1] = {
          ...prev,
          text: prev.text + span.text,
        };
      } else {
        merged.push(span);
      }
    }
    return {
      indent: row.indent,
      kind: row.kind,
      plain: row.plain,
      spans: merged,
    };
  });
}

/** Lowercase, normalize curly apostrophes, strip leading/trailing punctuation. */
function bareWord(word: string): string {
  return word
    .toLowerCase()
    .replace(/\u2019/g, "'")
    .replace(/^[^a-z]+|[^a-z']+$/g, "");
}

/** Split a paragraph into sentences while preserving common abbreviations and initials. */
export function splitSentences(text: string): string[] {
  const parts = text.split(
    /(?<=[.!?\u2026]["\u201D\u2019')\]]*)\s+(?=["\u201C\u2018(\[]?[A-Z0-9])/,
  );
  const out: string[] = [];
  for (const part of parts) {
    const prev = out[out.length - 1];
    if (prev !== undefined && (ABBR.test(prev) || /\b[A-Z]\.$/.test(prev))) {
      out[out.length - 1] = `${prev} ${part}`;
    } else {
      out.push(part);
    }
  }
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Pull long balanced parentheticals (>= 14 inner chars) out as comment chunks. */
export function splitChunks(sentence: string): Array<{ text: string; comment: boolean }> {
  const pairs: Array<[number, number]> = [];
  const stack: number[] = [];
  for (let i = 0; i < sentence.length; i++) {
    if (sentence[i] === "(") {
      stack.push(i);
    } else if (sentence[i] === ")" && stack.length > 0) {
      const start = stack.pop();
      if (start !== undefined) {
        pairs.push([start, i + 1]);
      }
    }
  }
  pairs.sort((a, b) => a[0] - b[0]);
  const groups: Array<[number, number]> = [];
  for (const pair of pairs) {
    const lastGroup = groups[groups.length - 1];
    if (!lastGroup || pair[0] >= lastGroup[1]) {
      groups.push(pair);
    }
  }
  const res: Array<{ text: string; comment: boolean }> = [];
  let last = 0;
  for (const [start, end] of groups) {
    if (end - start - 2 < 14) continue;
    const before = sentence.slice(last, start).trim();
    if (before) res.push({ text: before, comment: false });
    res.push({ text: sentence.slice(start, end), comment: true });
    last = end;
  }
  const rest = sentence.slice(last).trim();
  if (rest) res.push({ text: rest, comment: false });
  return res.flatMap((chunk, index) => {
    const previous = index > 0 ? res[index - 1] : undefined;
    if (!chunk.comment && /^[.,;:!?]+$/.test(chunk.text) && previous) {
      previous.text += chunk.text;
      return [];
    }
    return [chunk];
  });
}

/** Break a chunk into clause segments with indent depth 0-2. */
export function splitClauses(text: string): Array<{ text: string; depth: number }> {
  const words = text.split(/\s+/).filter(Boolean);
  const segs: Array<{ text: string; depth: number }> = [];
  let cur: string[] = [];
  let curLen = 0;
  let depth = 0;
  let nextDepth = 0;
  const total = text.length;
  let consumed = 0;
  const flush = () => {
    if (cur.length === 0) return;
    segs.push({ text: cur.join(" "), depth });
    depth = nextDepth;
    cur = [];
    curLen = 0;
  };
  for (const word of words) {
    const b = bareWord(word);
    const remaining = total - consumed;
    const isJoiner = SUBORD.has(b) || COORD.has(b) || ADVERB.has(b);
    if (cur.length > 0 && isJoiner && curLen >= (COORD.has(b) ? 24 : 14) && remaining >= 14) {
      nextDepth = SUBORD.has(b) ? Math.min(Math.max(depth, 0) + 1, 2) : 1;
      flush();
    }
    cur.push(word);
    curLen += word.length + 1;
    consumed += word.length + 1;
    if (/[,;:]$|[\u2014\u2013]$/.test(word) && curLen >= 18 && total - consumed >= 12) {
      nextDepth = Math.max(depth, 1);
      flush();
      // oxlint-disable-next-line t3code/no-em-dash-copy -- punctuation parser, not product copy
    } else if (word === "\u2014" || word === "\u2013") {
      cur.pop();
      if (cur.length > 0) {
        // oxlint-disable-next-line t3code/no-em-dash-copy -- punctuation parser, not product copy
        cur[cur.length - 1] = `${cur[cur.length - 1]} \u2014`;
      }
      nextDepth = Math.max(depth, 1);
      flush();
    }
  }
  flush();
  for (let i = segs.length - 1; i > 0; i--) {
    const current = segs[i];
    const previous = segs[i - 1];
    if (current && previous && current.text.length < 10) {
      previous.text += ` ${current.text}`;
      segs.splice(i, 1);
    }
  }
  return segs;
}

/** Greedy word wrap preferring breaks before soft prepositions near the end of a line. */
export function wrapLine(text: string, width: number): string[] {
  const effectiveWidth = Math.max(16, width);
  if (text.length <= effectiveWidth) return [text];
  const words = text.split(" ");
  const lines: string[] = [];
  let line: string[] = [];
  for (const word of words) {
    if (line.length > 0 && `${line.join(" ")} ${word}`.length > effectiveWidth) {
      let cut = line.length;
      for (let k = line.length - 1; k >= Math.max(1, line.length - 3); k--) {
        const candidate = line[k];
        if (candidate !== undefined && SOFT.has(bareWord(candidate))) {
          cut = k;
          break;
        }
      }
      lines.push(line.slice(0, cut).join(" "));
      line = line.slice(cut);
    }
    line.push(word);
  }
  if (line.length > 0) lines.push(line.join(" "));
  return lines;
}

/** Tokenize a line into highlighted semantic spans without raw HTML. */
export function tokenizeHighlight(text: string, sentenceStart: boolean): CodeshapeToken[] {
  const RE =
    /(https?:\/\/[^\s)]+)|(\u201C[^\u201D]{1,240}\u201D|"[^"\n]{1,240}"|\u2018[^\u2019]{1,240}\u2019)|([$€£]?\d+(?:[.,:]\d+)*(?:%|k|K|m|M|bn|B|x|st|nd|rd|th|s)?)|([A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ0-9'\u2019\-]*\*?)|(\s+)|([^\sA-Za-zÀ-ÖØ-öø-ÿ0-9]+)/g;
  const tokens: CodeshapeToken[] = [];
  let first = sentenceStart;
  let match: RegExpExecArray | null;
  while ((match = RE.exec(text)) !== null) {
    const [, url, str, num, word, ws, punct] = match;
    if (url) {
      tokens.push({ text: url, cls: "u" });
    } else if (str) {
      tokens.push({ text: str, cls: "s" });
    } else if (num) {
      tokens.push({ text: num, cls: "nu" });
    } else if (word) {
      const b = bareWord(word);
      let cls: CodeshapeTokenClass = null;
      if (NEG.has(b)) cls = "ng";
      else if (SUBORD.has(b) || COORD.has(b) || ADVERB.has(b)) cls = "k";
      else if (/^[A-Z]{2,}\*?$/.test(word.replace(/['\u2019]s$/, ""))) cls = "ac";
      else if (/^[A-Z][a-z]/.test(word) && !first && word !== "I") cls = "ty";
      tokens.push({ text: word, cls });
    } else if (ws) {
      tokens.push({ text: ws, cls: null });
    } else if (punct) {
      tokens.push({ text: punct, cls: "p" });
    }
    if (url || str || num || word) {
      first = false;
    }
  }
  return tokens;
}

/** Reshape a single prose paragraph into indented, highlighted rows. */
export function reshapeProseParagraph(
  input: string,
  maxLen: number = DEFAULT_CODESHAPE_WIDTH,
): CodeshapeRow[] {
  const normalized = input.replace(/\s+/g, " ").trim();
  if (!normalized) return [];

  const rows: CodeshapeRow[] = [];
  for (const sentence of splitSentences(normalized)) {
    if (sentence.length <= maxLen) {
      rows.push({
        indent: 0,
        kind: "prose",
        plain: sentence,
        tokens: tokenizeHighlight(sentence, true),
      });
      continue;
    }
    let firstSeg = true;
    let lastDepth = 0;
    for (const chunk of splitChunks(sentence)) {
      if (chunk.comment) {
        const d = Math.min(lastDepth + 1, 3);
        for (const ln of wrapLine(chunk.text, maxLen - d * 2)) {
          rows.push({
            indent: d,
            kind: "comment",
            plain: ln,
            tokens: [{ text: ln, cls: "c" }],
          });
        }
        continue;
      }
      for (const seg of splitClauses(chunk.text)) {
        const d = firstSeg ? 0 : Math.max(1, seg.depth);
        const wrapped = wrapLine(seg.text, maxLen - d * 2);
        wrapped.forEach((ln, index) => {
          rows.push({
            indent: d + (index > 0 ? 1 : 0),
            kind: "prose",
            plain: ln,
            tokens: tokenizeHighlight(ln, firstSeg && index === 0),
          });
        });
        lastDepth = d;
        firstSeg = false;
      }
    }
  }
  return rows;
}
