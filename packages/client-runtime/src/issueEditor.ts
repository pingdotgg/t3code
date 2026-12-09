import { parseFragment, serialize, type DefaultTreeAdapterTypes } from "parse5";

const allowedTags = new Set([
  "a",
  "b",
  "blockquote",
  "br",
  "code",
  "details",
  "div",
  "em",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "i",
  "li",
  "ol",
  "p",
  "pre",
  "s",
  "strong",
  "summary",
  "table",
  "tbody",
  "td",
  "th",
  "tr",
  "u",
  "ul",
]);

function allowedAttribute(tag: string, name: string, value: string): boolean {
  if (tag === "a" && name === "href") {
    const url = URL.parse(value);
    return url !== null && ["https:", "http:", "mailto:"].includes(url.protocol);
  }
  if (name === "data-jira-attrs") return /^[\da-f]{64}$/u.test(value);
  if (tag === "div" && name === "data-jira-node") return /^[\da-f]{64}$/u.test(value);
  if (tag === "div" && name === "contenteditable") return value === "false";
  if (tag === "details" && name === "open") return true;
  if (tag === "pre" && name === "data-language") return true;
  if (tag === "ol" && name === "start") {
    return /^\d+$/u.test(value) && Number.isSafeInteger(Number(value));
  }
  return (
    (tag === "td" || tag === "th") &&
    (name === "colspan" || name === "rowspan") &&
    /^\d{1,6}$/u.test(value)
  );
}

export function sanitizeIssueEditorHtml(html: string): string {
  const document = parseFragment(html);
  function sanitize(parent: DefaultTreeAdapterTypes.ParentNode): void {
    parent.childNodes = parent.childNodes.flatMap<DefaultTreeAdapterTypes.ChildNode>((node) => {
      if ("value" in node) return [node];
      if (!("tagName" in node)) return [];
      const isSpan = node.tagName === "span";
      const style = isSpan ? node.attrs.find(({ name }) => name === "style")?.value : undefined;
      const strikethrough =
        node.tagName === "strike" ||
        node.tagName === "del" ||
        (style !== undefined &&
          /(?:^|;)\s*text-decoration(?:-line)?\s*:[^;]*\bline-through\b/i.test(style));
      if (strikethrough) {
        node.nodeName = node.tagName = "s";
      } else if (isSpan) {
        sanitize(node);
        for (const child of node.childNodes) child.parentNode = parent;
        return node.childNodes;
      } else if (!allowedTags.has(node.tagName)) {
        return [];
      }
      node.attrs = node.attrs.filter(({ name, value }) =>
        allowedAttribute(node.tagName, name, value),
      );
      sanitize(node);
      return [node];
    });
  }
  sanitize(document);
  return serialize(document);
}

const escapeEditorText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export const appendIssueEditorTranscript = (html: string, text: string) =>
  `${html}<p>${escapeEditorText(text).replace(/\r\n?|\n/g, "<br>")}</p>`;

export const ISSUE_EDITOR_TABLE =
  "<table><tbody><tr><th><br></th><th><br></th></tr><tr><td><br></td><td><br></td></tr></tbody></table><p><br></p>";

// Chromium moves editable summary text out of details during insertHTML. Editors unlock it after insertion.
export const issueEditorExpand = (title: string) =>
  `<details open><summary contenteditable="false">${escapeEditorText(title)}</summary><p><br></p></details><p><br></p>`;
