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

function readGithubAlert(node: MarkdownAstNode, source: string): void {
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
      const prefix = ALERT_LINE_PREFIX.exec(source.slice(markerEnd, text.position.end?.offset));
      const lineStart = markerEnd + (prefix ? prefix[0].length - prefix[1]!.length : 0);
      let indent = prefix?.[1] ?? "";
      // An indented lazy line keeps its `>` as text, so that `>` starts the body, not a quote.
      while (
        remainder[0] === ">" &&
        indent.includes(">") &&
        !">\\&".includes(source[lineStart + indent.length] ?? ">")
      ) {
        indent = indent.replace(/>[ \t]*$/, "");
      }
      text.position.start = {
        line: start.line + 1,
        column: 1 + indent.length,
        offset: prefix ? lineStart + indent.length : start.offset + match[0].length,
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
  return (tree: MarkdownAstNode, file: unknown) => {
    // Source offsets skip a byte order mark, as remark-parse drops it.
    const source = String(file).replace(/^\uFEFF/, "");
    const visit = (node: MarkdownAstNode) => {
      node.children?.forEach(visit);
      readGithubAlert(node, source);
    };
    visit(tree);
  };
}
