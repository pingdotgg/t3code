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

export const GITHUB_ALERT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\r\n|\r|\n|$)/i;
const ALERT_LINE_PREFIX = /^[ \t]*(?:\r\n|\r|\n)((?:[ \t]*>)*[ \t]*)/;

function readGithubAlert(node: MarkdownAstNode, source: string | undefined): void {
  if (node.type !== "blockquote" || node.data?.hProperties?.dataAlert) return;
  const paragraph = node.children?.[0];
  const text = paragraph?.children?.[0];
  if (paragraph?.type !== "paragraph" || text?.type !== "text" || typeof text.value !== "string") {
    return;
  }
  const match = GITHUB_ALERT_MARKER.exec(text.value);
  if (!match?.[1]) return;

  const remainder = text.value.slice(match[0].length);
  // An empty remainder may have next-line sibling content; preserve whether the marker ended its line.
  const markerEndsItsLine = /[\r\n]$/.test(match[0]);
  const followedByBreak = !markerEndsItsLine && paragraph.children?.[1]?.type === "break";
  if (remainder.length > 0) {
    text.value = remainder;
    const start = text.position?.start;
    if (text.position && start?.offset !== undefined) {
      const markerEnd = start.offset + match[0].replace(/[\r\n]+$/, "").length;
      const limit =
        source === undefined
          ? 0
          : Math.min(text.position.end?.offset ?? source.length, source.length);
      const prefix =
        source !== undefined && markerEnd <= limit
          ? ALERT_LINE_PREFIX.exec(source.slice(markerEnd, limit))
          : null;
      text.position.start = {
        line: start.line + 1,
        column: prefix ? 1 + (prefix[1]?.length ?? 0) : 1,
        offset: prefix ? markerEnd + prefix[0].length : start.offset + match[0].length,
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
    const source = file === undefined ? undefined : String(file).replace(/^\uFEFF/, "");
    const visit = (node: MarkdownAstNode) => {
      node.children?.forEach(visit);
      readGithubAlert(node, source);
    };
    visit(tree);
  };
}
