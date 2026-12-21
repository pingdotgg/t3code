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

export interface GithubAlertSourceMarker {
  readonly kind: string;
  /** The marker itself is written unescaped in the source, not only its rendered text. */
  readonly unescaped: boolean;
}

const LIST_PREFIX = /^(?:[ \t]{0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)*/;
const QUOTE_LINE = /^[ \t]{0,3}((?:>[ \t]?)+)(.*)$/;
const FENCE_LINE = /^[ \t]{0,3}(`{3,}|~{3,})/;

/**
 * The quote-first-block markers a parser will see as alert-shaped text, in document order.
 * Escaped or entity-written markers still render as `[!WARNING]`, so their raw source decides
 * whether they are an alert. Fenced code and later quote paragraphs are skipped.
 */
export function githubAlertSourceMarkers(markdown: string): GithubAlertSourceMarker[] {
  const markers: GithubAlertSourceMarker[] = [];
  const source = markdown.replace(/^\uFEFF/, "").replace(/\r(?!\n)/g, "\n");
  let fence: string | null = null;
  let quoteStarted = false;
  for (const rawLine of source.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const fenceLine = FENCE_LINE.exec(line)?.[1];
    if (fence) {
      if (fenceLine?.startsWith(fence[0]!) && fenceLine.length >= fence.length) fence = null;
      continue;
    }
    if (fenceLine) {
      fence = fenceLine;
      continue;
    }
    const listless = line.slice(LIST_PREFIX.exec(line)?.[0].length ?? 0);
    const quote = QUOTE_LINE.exec(listless);
    if (!quote) {
      quoteStarted = false;
      continue;
    }
    const content = quote[2] ?? "";
    if (content.trim() === "") continue;
    if (!quoteStarted) {
      const match = GITHUB_ALERT_MARKER_PREFIX.exec(decodeString(content));
      if (match?.[1]) {
        const raw = GITHUB_ALERT_MARKER_PREFIX.exec(content);
        markers.push({
          kind: match[1].toLowerCase(),
          unescaped: raw?.[1]?.toLowerCase() === match[1].toLowerCase(),
        });
      }
    }
    quoteStarted = true;
  }
  return markers;
}

function alertSource(file: unknown): string | undefined {
  if (typeof file === "string") return file;
  if (file === undefined || file === null) return undefined;
  if (typeof file === "object" && "value" in file) {
    const value = (file as { value?: unknown }).value;
    if (typeof value === "string") return value;
  }
  return String(file);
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
  if (source !== undefined && start?.offset !== undefined) {
    const raw = GITHUB_ALERT_MARKER_PREFIX.exec(source.slice(start.offset));
    if (raw?.[1]?.toLowerCase() !== match[1].toLowerCase()) return;
  }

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
