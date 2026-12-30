interface MarkdownAstNode {
  type?: string;
  value?: unknown;
  data?: { hProperties?: Record<string, unknown> | undefined } | undefined;
  position?: { start: { line: number; column: number; offset?: number | undefined } } | undefined;
  children?: MarkdownAstNode[];
}

export const GITHUB_ALERT_MARKER_PREFIX = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i;
export const GITHUB_ALERT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\r\n|\r|\n|$)/i;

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
      if (node.type === "paragraph" || node.type === "heading" || node.type === "table") return;
      node.children?.forEach(visit);
      readGithubAlert(node, source);
    };
    visit(tree);
  };
}
