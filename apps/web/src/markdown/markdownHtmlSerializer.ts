import {
  HTML_TABLE_STYLE,
  htmlCellStyle,
  nonBreakingSpaces,
} from "@t3tools/shared/markdownClipboard";
import { parseUrl } from "@t3tools/shared/url";
import type { Nodes, Root } from "hast";
import { toHtml } from "hast-util-to-html";

import {
  collectMarkdownIds,
  createHeadingIdAssigner,
  decodeMarkdownFragmentId,
  legacyMarkdownFragmentId,
  SANITIZED_FRAGMENT_PREFIX,
} from "../components/chat/markdownFragments";

/** Prepare fresh, sanitized preview trees for editors without the app's CSS or controls. */
export function markdownHtmlSerializer(
  theme: "dark" | "light",
  reserved: ReadonlySet<string>,
  hasDocumentFootnotes: boolean,
  alertLabel: (kind: string) => string | undefined,
) {
  const targets = new Set(reserved);
  // Shared footnotes take priority over generated headings, even in later pieces.
  // Without shared footnotes the preview checks the local heading first.
  const anchors = hasDocumentFootnotes ? reserved : targets;
  const addHeadingIds = createHeadingIdAssigner(targets);
  const aliases = new Map<string, string>();
  const pending: Array<() => number | null> = [];
  const references = new Map<number, number>();
  const localIds = new Set<string>();
  let section = 0;
  const visit = (node: Nodes, numbers: readonly number[], rtl = false): void => {
    if (node.type !== "element") return;
    const props = node.properties;
    const rightToLeft = props.dir === "rtl" || (props.dir !== "ltr" && rtl);
    if (node.tagName === "picture") node.tagName = "span";
    if (node.tagName === "img") {
      const themed = theme === "dark" ? props.dataDarkSrc : props.dataLightSrc;
      // A workspace path would resolve against the destination editor's own URL.
      const src = [themed, props.src].find(
        (value) => typeof value === "string" && /^https?:\/\//i.test(value) && parseUrl(value),
      );
      if (typeof src === "string") {
        props.src = src;
        delete props.dataDarkSrc;
        delete props.dataLightSrc;
        delete props.dataLocalSrc;
      } else {
        node.tagName = "span";
        node.properties = props.id ? { id: props.id } : {};
        node.children = [{ type: "text", value: String(props.alt ?? "") }];
      }
    }
    if (node.tagName === "table") {
      props.style = HTML_TABLE_STYLE;
      // GitHub's paste helper would otherwise treat the entire document as a single spreadsheet.
      props.dataPasteMarkdownSkip = "";
    }
    if (node.tagName === "th" || node.tagName === "td") {
      props.style = htmlCellStyle(node.tagName, String(props.align ?? ""), rightToLeft);
    }
    if (node.tagName === "blockquote" && typeof props.dataAlert === "string") {
      const label = alertLabel(props.dataAlert);
      if (label)
        node.children.unshift({
          type: "element",
          tagName: "strong",
          properties: {},
          children: [{ type: "text", value: label }],
        });
    }
    const label =
      node.tagName === "a" && node.children[0]?.type === "text" ? node.children[0] : null;
    if (props.dataFootnoteRef !== undefined && !/^[1-9]\d*$/.test(label?.value ?? "")) {
      node.tagName = "span";
      node.properties = props.id ? { id: props.id } : {};
    } else if (props.dataFootnoteRef !== undefined && label) {
      const number = numbers[Number(label.value) - 1] ?? Number(label.value);
      const count = (references.get(number) ?? 0) + 1;
      references.set(number, count);
      label.value = String(number);
      delete props.ariaDescribedBy;
      props.id = `${SANITIZED_FRAGMENT_PREFIX}user-content-fnref-${number}${count > 1 ? `-${count}` : ""}`;
      props.href = `#user-content-fn-${number}`;
    }
    // The preview resolves fragment links against prefixed IDs. Paste targets use literal hrefs.
    if (
      node.tagName === "a" &&
      typeof props.href === "string" &&
      props.href.startsWith("#") &&
      props.href.length > 1
    ) {
      const href = props.href;
      const id = decodeMarkdownFragmentId(href);
      const target = SANITIZED_FRAGMENT_PREFIX + id;
      // Words prefixes footnotes before sanitization. An explicit anchor wins the short spelling.
      const isFootnote =
        /^(?:fn-\d+|fnref-\d+(?:-\d+)?)$/.test(id) &&
        !anchors.has(target) &&
        reserved.has(SANITIZED_FRAGMENT_PREFIX + target);
      props.href = isFootnote
        ? `#${SANITIZED_FRAGMENT_PREFIX}${target}`
        : `#${SANITIZED_FRAGMENT_PREFIX}${href.slice(1)}`;
      const local = localIds.has(props.href.slice(1));
      if (local) props.href += `:part-${section}`;
      // An exact heading in a later piece wins over a local note or legacy alias.
      if (!targets.has(target) && !(hasDocumentFootnotes && isFootnote)) {
        const fallback = props.href;
        pending.push(() => {
          let resolved = fallback;
          if (targets.has(target)) resolved = `#${SANITIZED_FRAGMENT_PREFIX}${href.slice(1)}`;
          else if (!local) resolved = aliases.get(legacyMarkdownFragmentId(id)) ?? fallback;
          if (resolved === fallback) return null;
          props.href = resolved;
          return resolved.length - fallback.length;
        });
      }
    }
    if (typeof props.id === "string") {
      const alias = legacyMarkdownFragmentId(props.id);
      if (localIds.has(props.id)) props.id += `:part-${section}`;
      if (alias && !aliases.has(alias)) aliases.set(alias, `#${encodeURIComponent(props.id)}`);
    }
    if (node.tagName === "input" && props.type === "checkbox") {
      node.tagName = "span";
      node.properties = props.id ? { id: props.id } : {};
      node.children = [{ type: "text", value: props.checked ? "☑" : "☐" }];
    } else if (props.dataMarkdownMath && typeof props.dataMarkdownCopy === "string") {
      node.tagName = props.dataMarkdownMath === "display" ? "pre" : "code";
      node.properties = {};
      node.children = [{ type: "text", value: props.dataMarkdownCopy.trim() }];
    } else {
      for (const child of node.children) {
        if (node.tagName !== "pre" && child.type === "element" && child.tagName === "code") {
          // Writer ignores white-space on paste. Keep ordinary word breaks wrappable.
          for (const part of child.children) {
            if (part.type === "text")
              part.value = part.value.replace(/ {2,}|^ | $|\t/g, nonBreakingSpaces);
          }
        }
        visit(child, numbers, rightToLeft);
      }
    }
  };
  return (tree: Root, numbers: readonly number[] = []) => {
    // Above the shared footnote limit each piece restarts at 1, including its backlinks.
    if (!hasDocumentFootnotes) {
      references.clear();
      localIds.clear();
      const notes = tree.children.findLast(
        (child) => child.type === "element" && child.properties.dataFootnotes !== undefined,
      );
      if (notes) section += 1;
      if (notes && section > 1) {
        collectMarkdownIds(notes, localIds);
        for (const id of localIds)
          if (!/^user-content-user-content-fn(?:-\d+|ref-\d+(?:-\d+)?)$/.test(id))
            localIds.delete(id);
      }
    }
    addHeadingIds(tree);
    for (const child of tree.children) visit(child, numbers);
    const html = toHtml(tree);
    if (!pending.length) return html;
    const links = pending.splice(0);
    return {
      length: html.length,
      render: (remaining: number) => {
        let changed = false;
        let length = html.length;
        for (const resolve of links) {
          const delta = resolve();
          if (delta === null) continue;
          changed = true;
          length += delta;
          if (length > remaining) return null;
        }
        return changed ? toHtml(tree) : html;
      },
    };
  };
}
