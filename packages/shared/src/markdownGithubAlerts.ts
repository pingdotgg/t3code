import { decodeString } from "micromark-util-decode-string";

interface MarkdownAstNode {
  type?: string;
  value?: unknown;
  data?: { hProperties?: Record<string, unknown> | undefined } | undefined;
  position?: { start: { line: number; column: number; offset?: number | undefined } } | undefined;
  children?: MarkdownAstNode[];
}

export const GITHUB_ALERT_MARKER_PREFIX = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i;
export const GITHUB_ALERT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\r\n|\r|\n|$)/i;

const LIST_PREFIX = /^(?:[ \t]{0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)*/;
const QUOTE_LINE = /^[ \t]{0,3}(?:>[ \t]?)+(.*)$/;
const FENCE_LINE = /^[ \t]{0,3}(`{3,}|~{3,})/;

/** Whether the alert marker whose text starts at `offset` is written as is, not escaped. */
export function githubAlertMarkerWrittenAt(source: string, offset: number | undefined): boolean {
  return offset === undefined || GITHUB_ALERT_MARKER_PREFIX.test(source.slice(offset, offset + 12));
}

/**
 * For trees without source positions: called on the opening text of each quote in document
 * order, says whether it opens with an alert marker written as is. Escaped and entity-written
 * markers render as the same text, so the quotes' first lines in `markdown` decide; a quote
 * no line accounts for, such as raw HTML, keeps its marker.
 */
export function githubAlertMarkerReader(markdown: string): (text: string) => boolean {
  let markers: Array<{ kind: string; written: boolean }> | undefined;
  let index = 0;
  return (text) => {
    const kind = GITHUB_ALERT_MARKER_PREFIX.exec(text)?.[1]?.toLowerCase();
    if (!kind) return false;
    markers ??= sourceAlertMarkers(markdown);
    const next = markers[index];
    if (next?.kind !== kind) return true;
    index++;
    return next.written;
  };
}

function sourceAlertMarkers(markdown: string) {
  const markers: Array<{ kind: string; written: boolean }> = [];
  let fence: string | null = null;
  let quoteStarted = false;
  for (const line of markdown.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/)) {
    const fenceLine = FENCE_LINE.exec(line)?.[1];
    if (fence) {
      if (fenceLine?.startsWith(fence[0]!) && fenceLine.length >= fence.length) fence = null;
      continue;
    }
    if (fenceLine) {
      fence = fenceLine;
      continue;
    }
    const quote = QUOTE_LINE.exec(line.slice(LIST_PREFIX.exec(line)![0].length));
    if (!quote) {
      quoteStarted = false;
      continue;
    }
    const content = quote[1]!.replace(/^[ \t]+/, "");
    if (content === "") continue;
    if (!quoteStarted) {
      const kind = GITHUB_ALERT_MARKER_PREFIX.exec(decodeString(content))?.[1]?.toLowerCase();
      if (kind) markers.push({ kind, written: GITHUB_ALERT_MARKER_PREFIX.test(content) });
    }
    quoteStarted = true;
  }
  return markers;
}

function alertSource(file: unknown): string | undefined {
  const value =
    typeof file === "string"
      ? file
      : typeof file === "object" && file !== null && "value" in file
        ? file.value
        : undefined;
  // Remark's offsets start after a byte order mark.
  return typeof value === "string" ? value.replace(/^\uFEFF/, "") : undefined;
}

function readGithubAlert(node: MarkdownAstNode, source: string | undefined): void {
  if (node.type !== "blockquote" || node.data?.hProperties?.dataAlert) return;
  const paragraph = node.children?.[0];
  const text = paragraph?.children?.[0];
  if (paragraph?.type !== "paragraph" || text?.type !== "text" || typeof text.value !== "string") {
    return;
  }
  const match = GITHUB_ALERT_MARKER.exec(text.value);
  if (!match?.[1]) return;

  const start = text.position?.start;
  if (source !== undefined && !githubAlertMarkerWrittenAt(source, start?.offset)) return;

  const remainder = text.value.slice(match[0].length);
  // An empty remainder may have next-line sibling content; preserve whether the marker ended its line.
  const markerEndsItsLine = /[\r\n]$/.test(match[0]);
  const followedByBreak = !markerEndsItsLine && paragraph.children?.[1]?.type === "break";
  if (remainder.length > 0) {
    text.value = remainder;
    if (text.position && start?.offset !== undefined) {
      const offset = start.offset + match[0].length;
      text.position.start = { line: start.line + 1, column: 1, offset };
    }
  } else if (markerEndsItsLine || followedByBreak || paragraph.children?.length === 1) {
    paragraph.children?.splice(0, followedByBreak ? 2 : 1);
    if (paragraph.children?.length === 0) {
      node.children?.shift();
    }
  } else {
    return;
  }

  node.data = {
    ...node.data,
    hProperties: {
      ...node.data?.hProperties,
      dataAlert: match[1].toLowerCase(),
    },
  };
}

export function remarkGithubAlerts() {
  return (tree: MarkdownAstNode, file?: unknown) => {
    const source = alertSource(file);
    const visit = (node: MarkdownAstNode) => {
      node.children?.forEach(visit);
      readGithubAlert(node, source);
    };
    visit(tree);
  };
}
