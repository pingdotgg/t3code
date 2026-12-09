import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { ISSUE_HTML_MAX_COLUMN_SPAN, ISSUE_HTML_MAX_ROW_SPAN } from "@t3tools/contracts";
import * as NodeUtil from "node:util";

import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import {
  adfToMarkdown,
  attr,
  children,
  isNode,
  markdownToAdf,
  orderedListStart,
  type AdfNode,
} from "./adf.ts";
import { htmlAttr } from "./richBody.ts";

type HtmlNode = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;
type Mark = NonNullable<AdfNode["marks"]>[number];

const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

function safeHref(value: string | undefined) {
  const url = value === undefined ? null : URL.parse(value);
  return url && ["https:", "http:", "mailto:"].includes(url.protocol) ? value : undefined;
}

const headings = ["h1", "h2", "h3", "h4", "h5", "h6"];

const digest = (value: unknown) => {
  const json = JSON.stringify(value, (_key, entry: unknown) =>
    typeof entry === "object" && entry !== null && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.entries(entry).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : entry,
  );
  return bytesToHex(sha256(new TextEncoder().encode(json)));
};
export const editorRevision = (document: unknown) => digest(document ?? null);

export function editorTextLength(node: AdfNode): number {
  const text = node.text?.length ?? 0;
  const title =
    node.type === "expand" || node.type === "nestedExpand" ? (attr(node, "title")?.length ?? 0) : 0;
  return (
    text + title + children(node).reduce((length, child) => length + editorTextLength(child), 0)
  );
}
const metadataId = (node: AdfNode) =>
  node.attrs && Object.keys(node.attrs).length ? digest([node.type, node.attrs]) : null;
const metadataAttribute = (node: AdfNode) => {
  const id = metadataId(node);
  return id === null ? "" : ` data-jira-attrs="${id}"`;
};

function editorMetadata(document: AdfNode): ReadonlyMap<string, AdfNode> {
  const metadata = new Map<string, AdfNode>();
  function visit(node: AdfNode) {
    const id = metadataId(node);
    if (id !== null) metadata.set(id, node);
    children(node).forEach(visit);
  }
  visit(document);
  return metadata;
}

function toHtml(node: AdfNode): string {
  const inner = () => children(node).map(toHtml).join("");
  const tag = (name: string, attrs = "") =>
    `<${name}${attrs}${metadataAttribute(node)}>${inner()}</${name}>`;
  switch (node.type) {
    case "text":
      return (node.marks ?? []).reduce(
        (text, mark) => {
          switch (mark.type) {
            case "strong":
              return `<strong>${text}</strong>`;
            case "em":
              return `<em>${text}</em>`;
            case "strike":
              return `<s>${text}</s>`;
            case "code":
              return `<code>${text}</code>`;
            case "underline":
              return `<u>${text}</u>`;
            case "link": {
              const href = safeHref(
                typeof mark.attrs?.["href"] === "string" ? mark.attrs["href"] : undefined,
              );
              return href === undefined ? text : `<a href="${escape(href)}">${text}</a>`;
            }
            default:
              return text;
          }
        },
        escape(node.text ?? ""),
      );
    case "doc":
      return inner();
    case "paragraph":
      return children(node).length ? tag("p") : `<p${metadataAttribute(node)}><br></p>`;
    case "heading":
      return tag(headings[(Number(node.attrs?.["level"]) || 1) - 1] ?? "h1");
    case "bulletList":
    case "taskList":
      return tag("ul");
    case "orderedList": {
      const order = orderedListStart(node);
      return tag("ol", order === undefined ? "" : ` start="${order}"`);
    }
    case "listItem":
      return tag("li");
    case "taskItem":
      return `<li>${node.attrs?.["state"] === "DONE" ? "[x]" : "[ ]"} ${inner()}</li>`;
    case "blockquote":
    case "panel":
      return tag("blockquote");
    case "hardBreak":
      return "<br>";
    case "rule":
      return `<hr${metadataAttribute(node)}>`;
    case "codeBlock":
      return tag(
        "pre",
        attr(node, "language") ? ` data-language="${escape(attr(node, "language")!)}"` : "",
      );
    case "table":
      return `<table${metadataAttribute(node)}><tbody>${inner()}</tbody></table>`;
    case "tableRow":
      return tag("tr");
    case "tableCell":
    case "tableHeader": {
      const attrs = ["colspan", "rowspan"]
        .flatMap((name) => {
          const value = node.attrs?.[name];
          return typeof value === "number" && Number.isSafeInteger(value)
            ? [` ${name}="${value}"`]
            : [];
        })
        .join("");
      return tag(node.type === "tableCell" ? "td" : "th", attrs);
    }
    case "expand":
    case "nestedExpand":
      return `<details open${metadataAttribute(node)}><summary>${escape(attr(node, "title") ?? "")}</summary>${inner()}</details>`;
    case "media":
    case "mediaInline":
    case "mediaGroup":
    case "mediaSingle":
      break;
    default:
      if (children(node).length > 0) return inner();
  }
  return escape(adfToMarkdown({ type: "doc", content: [node] }));
}

const textOf = (node: HtmlNode): string => {
  if ("value" in node) return node.value;
  if (!("tagName" in node)) return "";
  return node.tagName === "br" ? "\n" : node.childNodes.map(textOf).join("");
};
const elements = (nodes: ReadonlyArray<HtmlNode>) =>
  nodes.filter((node): node is Element => "tagName" in node);
const ignored = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "template",
  "noscript",
  "svg",
  "math",
]);
const htmlMark: Readonly<Record<string, string>> = {
  b: "strong",
  strong: "strong",
  i: "em",
  em: "em",
  u: "underline",
  s: "strike",
  strike: "strike",
  del: "strike",
  code: "code",
};

function inline(node: HtmlNode, marks: ReadonlyArray<Mark>): AdfNode[] {
  if ("value" in node) {
    if (!node.value) return [];
    const code = marks.some((mark) => mark.type === "code");
    const kept = marks.filter(
      (mark, index) =>
        marks.findIndex((other) => other.type === mark.type) === index &&
        (!code || mark.type === "code" || mark.type === "link"),
    );
    return [
      {
        type: "text",
        text: node.value.replaceAll("\u00a0", " "),
        ...(kept.length ? { marks: kept } : {}),
      },
    ];
  }
  if (!("tagName" in node) || ignored.has(node.tagName)) return [];
  if (node.tagName === "br") return [{ type: "hardBreak" }];
  const href = node.tagName === "a" ? safeHref(htmlAttr(node, "href")) : undefined;
  const kind =
    node.tagName === "span" &&
    /(?:^|;)\s*text-decoration(?:-line)?\s*:[^;]*\bline-through\b/i.test(
      htmlAttr(node, "style") ?? "",
    )
      ? "strike"
      : Object.hasOwn(htmlMark, node.tagName)
        ? htmlMark[node.tagName]
        : undefined;
  const mark =
    href === undefined ? (kind ? { type: kind } : null) : { type: "link", attrs: { href } };
  return node.childNodes.flatMap((child) => inline(child, mark ? [...marks, mark] : marks));
}

function paragraph(nodes: ReadonlyArray<HtmlNode>): AdfNode {
  const content = nodes.flatMap((node) => inline(node, []));
  return {
    type: "paragraph",
    content: content.length === 1 && content[0]?.type === "hardBreak" ? [] : content,
  };
}

type Position = "root" | "expand" | "cell" | "nested";
const htmlBlocks = new Set([
  "div",
  "p",
  "hr",
  "ul",
  "ol",
  "pre",
  "blockquote",
  "table",
  "details",
  ...headings,
]);
const withParagraph = (content: AdfNode[]) =>
  content.length > 0 ? content : [{ type: "paragraph" }];

function nestedExpandBlocks(node: AdfNode): AdfNode[] {
  switch (node.type) {
    case "paragraph":
    case "heading":
      return [node];
    case "codeBlock":
      return [{ type: "paragraph", content: children(node) }];
    case "nestedExpand": {
      const title = attr(node, "title");
      return [
        ...(title ? [{ type: "paragraph", content: [{ type: "text", text: title }] }] : []),
        ...children(node).flatMap(nestedExpandBlocks),
      ];
    }
    default:
      return children(node).flatMap(nestedExpandBlocks);
  }
}

function tableSpan(cell: Element, name: "colspan" | "rowspan", rowsRemaining: number) {
  const value = htmlAttr(cell, name);
  const span = value !== undefined && /^\d+$/u.test(value) ? Number(value) : NaN;
  if (name === "rowspan" && span === 0) return rowsRemaining;
  const max = name === "colspan" ? ISSUE_HTML_MAX_COLUMN_SPAN : ISSUE_HTML_MAX_ROW_SPAN;
  return Number.isSafeInteger(span) && span > 0 && span <= max ? span : undefined;
}

function readBlocks(
  nodes: ReadonlyArray<HtmlNode>,
  position: Position,
  metadata: ReadonlyMap<string, AdfNode>,
  recover?: (id: string) => AdfNode | undefined,
): AdfNode[] {
  function keepAttributes(
    element: Element,
    node: AdfNode,
    edited: ReadonlyArray<string> = [],
  ): AdfNode {
    const original = metadata.get(htmlAttr(element, "data-jira-attrs") ?? "");
    if (original?.type !== node.type) return node;
    const spanChanged =
      (node.type === "tableCell" || node.type === "tableHeader") &&
      (original.attrs?.["colspan"] ?? 1) !== (node.attrs?.["colspan"] ?? 1);
    const retained = Object.entries(original.attrs ?? {}).filter(
      ([key]) => !edited.includes(key) && !(spanChanged && key === "colwidth"),
    );
    const attrs = { ...Object.fromEntries(retained), ...node.attrs };
    return Object.keys(attrs).length ? { ...node, attrs } : node;
  }
  const blocks: AdfNode[] = [];
  let pending: HtmlNode[] = [];
  function flush() {
    if (pending.some((node) => "tagName" in node || ("value" in node && node.value.trim()))) {
      blocks.push(paragraph(pending));
    }
    pending = [];
  }
  for (const node of nodes) {
    if (!("tagName" in node) || !htmlBlocks.has(node.tagName)) {
      pending.push(node);
      continue;
    }
    flush();
    const kept = position === "root" ? htmlAttr(node, "data-jira-node") : undefined;
    if (kept !== undefined) {
      const original = recover?.(kept);
      if (original) blocks.push(original);
      continue;
    }
    const content = node.childNodes;
    const push = (block: AdfNode, edited?: ReadonlyArray<string>) =>
      blocks.push(keepAttributes(node, block, edited));
    const level = headings.indexOf(node.tagName) + 1;
    if (level > 0) {
      const p = paragraph(content);
      push(position === "nested" ? p : { ...p, type: "heading", attrs: { level } });
      continue;
    }
    switch (node.tagName) {
      case "div":
        blocks.push(...readBlocks(content, position, metadata, recover));
        break;
      case "p":
        push(paragraph(content));
        break;
      case "hr":
        if (position !== "nested") push({ type: "rule" });
        break;
      case "pre": {
        const code = textOf(node);
        const language = htmlAttr(node, "data-language");
        push(
          {
            type: "codeBlock",
            ...(language ? { attrs: { language } } : {}),
            content: code ? [{ type: "text", text: code }] : [],
          },
          ["language"],
        );
        break;
      }
      case "blockquote": {
        const quoted = readBlocks(content, "nested", metadata);
        if (position === "nested") blocks.push(...quoted);
        else push({ type: "blockquote", content: withParagraph(quoted) });
        break;
      }
      case "ul":
      case "ol": {
        const start = htmlAttr(node, "start");
        const order = start !== undefined && /^\d+$/u.test(start) ? Number(start) : NaN;
        const listItems = elements(content)
          .filter((item) => item.tagName === "li")
          .map((item) => {
            const body = readBlocks(item.childNodes, "nested", metadata);
            return keepAttributes(item, {
              type: "listItem",
              content: body[0]?.type === "paragraph" ? body : [{ type: "paragraph" }, ...body],
            });
          });
        if (listItems.length > 0)
          push(
            {
              type: node.tagName === "ol" ? "orderedList" : "bulletList",
              ...(node.tagName === "ol" && Number.isSafeInteger(order) ? { attrs: { order } } : {}),
              content: listItems,
            },
            node.tagName === "ol" ? ["order"] : undefined,
          );
        break;
      }
      case "table": {
        const groups = elements(content).map((section) =>
          ["thead", "tbody", "tfoot"].includes(section.tagName)
            ? elements(section.childNodes).filter((row) => row.tagName === "tr")
            : section.tagName === "tr"
              ? [section]
              : [],
        );
        const rows = groups
          .flatMap((group) =>
            group.map((row, index) =>
              keepAttributes(row, {
                type: "tableRow",
                content: elements(row.childNodes)
                  .filter((cell) => cell.tagName === "td" || cell.tagName === "th")
                  .map((cell): AdfNode => {
                    const attrs = Object.fromEntries(
                      (["colspan", "rowspan"] as const).flatMap((name) => {
                        const span = tableSpan(cell, name, group.length - index);
                        return span === undefined ? [] : [[name, span]];
                      }),
                    );
                    return keepAttributes(
                      cell,
                      {
                        type: cell.tagName === "td" ? "tableCell" : "tableHeader",
                        ...(Object.keys(attrs).length ? { attrs } : {}),
                        content: withParagraph(readBlocks(cell.childNodes, "cell", metadata)),
                      },
                      ["colspan", "rowspan"],
                    );
                  }),
              }),
            ),
          )
          .filter((row) => children(row).length);
        if (rows.length) {
          if (position === "root" || position === "expand") push({ type: "table", content: rows });
          else
            blocks.push(
              ...rows.flatMap((row) => children(row).flatMap((cell) => [...children(cell)])),
            );
        }
        break;
      }
      case "details": {
        const title = elements(content).find((child) => child.tagName === "summary");
        const body = content.filter((child) => child !== title);
        if (position === "expand" || position === "nested") {
          if (title && textOf(title)) blocks.push(paragraph(title.childNodes));
          blocks.push(...readBlocks(body, position, metadata));
          break;
        }
        const expanded = readBlocks(body, "expand", metadata);
        push({
          type: position === "cell" ? "nestedExpand" : "expand",
          attrs: { title: title ? textOf(title) : "" },
          content: withParagraph(
            position === "cell" ? expanded.flatMap(nestedExpandBlocks) : expanded,
          ),
        });
        break;
      }
    }
  }
  flush();
  return blocks;
}

function normalize({ content, marks, attrs, ...node }: AdfNode): AdfNode {
  return {
    ...node,
    ...(marks?.length ? { marks: [...marks].sort((a, b) => a.type.localeCompare(b.type)) } : {}),
    ...(attrs && Object.keys(attrs).length ? { attrs } : {}),
    ...(content?.length ? { content: content.map(normalize) } : {}),
  };
}

function editableBlock(node: AdfNode, metadata: ReadonlyMap<string, AdfNode>) {
  const html = toHtml(node);
  const [first, ...remaining] = readBlocks(parseFragment(html).childNodes, "root", metadata);
  return first &&
    remaining.length === 0 &&
    NodeUtil.isDeepStrictEqual(normalize(first), normalize(node))
    ? html
    : null;
}

export function editorHtml(document: unknown): string | null {
  if (document == null) return "";
  if (typeof document === "string") return toHtml(markdownToAdf(document));
  if (!isNode(document) || document.type !== "doc") return null;
  const metadata = editorMetadata(document);
  return children(document)
    .map(
      (node) =>
        editableBlock(node, metadata) ??
        `<div contenteditable="false" data-jira-node="${digest(node)}">${toHtml(node)}</div>`,
    )
    .join("");
}

export function editorDocument(
  html: string,
  original?: unknown,
): (AdfNode & { readonly version: 1 }) | null {
  const protectedNodes = new Map<string, AdfNode[]>();
  const metadata = isNode(original) ? editorMetadata(original) : new Map<string, AdfNode>();
  if (isNode(original)) {
    for (const node of children(original)) {
      if (editableBlock(node, metadata) !== null) continue;
      const id = digest(node);
      const batch = protectedNodes.get(id) ?? [];
      batch.push(node);
      protectedNodes.set(id, batch);
    }
  }
  const document = parseFragment(html);
  if (isNode(original)) {
    function hasStaleMetadata(node: HtmlNode): boolean {
      if (!("tagName" in node)) return false;
      const id = htmlAttr(node, "data-jira-attrs");
      return (id !== undefined && !metadata.has(id)) || node.childNodes.some(hasStaleMetadata);
    }
    if (document.childNodes.some(hasStaleMetadata)) return null;
  }
  let invalid = false;
  const content = readBlocks(document.childNodes, "root", metadata, (id) => {
    const node = protectedNodes.get(id)?.shift();
    if (!node) invalid = true;
    return node;
  });
  if (invalid || [...protectedNodes.values()].some((batch) => batch.length > 0)) return null;
  return { version: 1, type: "doc", content };
}
