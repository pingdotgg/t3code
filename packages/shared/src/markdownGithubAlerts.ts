interface MarkdownAstNode {
  type?: string;
  value?: unknown;
  data?: { hProperties?: Record<string, unknown> | undefined } | undefined;
  position?:
    | {
        start: { line: number; column: number; offset?: number | undefined };
        end?: { offset?: number | undefined } | undefined;
      }
    | undefined;
  children?: MarkdownAstNode[];
}

export const GITHUB_ALERT_MARKER_PREFIX = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i;
export const GITHUB_ALERT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\r\n|\r|\n|$)/i;
const ALERT_LINE_PREFIX = /^[ \t]*(?:\r\n|\r|\n)([ \t>]*)/;
// CommonMark numeric references allow up to 7 decimal or 6 hex digits; `&Gt;` is U+226B, not `>`.
const GT_ENTITY = /^&(?:gt|GT|#0{0,5}62|#[xX]0{0,4}3[eE]);/;

/** Whether the alert marker whose text starts at `offset` is written as is, not escaped. */
export function githubAlertMarkerWrittenAt(source: string, offset: number | undefined): boolean {
  return offset === undefined || GITHUB_ALERT_MARKER_PREFIX.test(source.slice(offset, offset + 12));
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

function alertBodyOffset(
  source: string,
  lineStart: number,
  indent: string,
  limit: number,
  body: string,
): number {
  let needed = 0;
  for (
    let i = 0;
    i < body.length && (body[i] === ">" || body[i] === " " || body[i] === "\t");
    i++
  ) {
    if (body[i] === ">") needed++;
  }
  let pos = lineStart + indent.length;
  // Count leading `>` characters produced after `indent` so only literal ones inside `indent` are kept.
  while (needed > 0 && pos < limit) {
    const ch = source[pos];
    if (ch === " " || ch === "\t") pos++;
    else if (ch === ">") {
      pos++;
      needed--;
    } else if (ch === "\\" && source[pos + 1] === ">") {
      pos += 2;
      needed--;
    } else {
      const entity =
        ch === "&" ? GT_ENTITY.exec(source.slice(pos, Math.min(pos + 10, limit))) : null;
      if (!entity) break;
      pos += entity[0].length;
      needed--;
    }
  }
  let offset = lineStart + indent.length;
  for (let i = indent.length - 1; i >= 0 && needed > 0; i--) {
    if (indent[i] === ">") {
      offset = lineStart + i;
      needed--;
    }
  }
  return offset;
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
      const markerEnd = start.offset + match[0].replace(/[\r\n]+$/, "").length;
      const limit = text.position.end?.offset ?? source?.length ?? markerEnd;
      const prefix =
        source === undefined ? null : ALERT_LINE_PREFIX.exec(source.slice(markerEnd, limit));
      const lineStart = markerEnd + (prefix ? prefix[0].length - prefix[1]!.length : 0);
      const offset =
        source !== undefined && prefix
          ? alertBodyOffset(source, lineStart, prefix[1]!, limit, remainder)
          : start.offset + match[0].length;
      text.position.start = {
        line: start.line + 1,
        column: prefix ? 1 + (offset - lineStart) : 1,
        offset,
      };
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
