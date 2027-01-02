import type { EpubPage } from "./officePreviewProtocol";
import template from "./epubPage.html?raw";
import css from "./epubPage.css?inline";
import { previewHtml } from "./previewHtml";

const mathNamespace = "http://www.w3.org/1998/Math/MathML";

// A styled book gets a white page in every theme, so its own dark mode must never apply. Comments,
// escapes and strings match first and stay as written; an unclosed string ends with its line.
// Strings hold embedded fonts of many megabytes: a group repeated per character overflows the stack.
const darkRules =
  /\/\*[\s\S]*?(?:\*\/|$)|\\[\s\S]|"[^"\\\r\n\f]*(?:\\\r?[\s\S][^"\\\r\n\f]*)*"?|'[^'\\\r\n\f]*(?:\\\r?[\s\S][^'\\\r\n\f]*)*'?|prefers-color-scheme\s*:\s*(dark|light)|color-scheme\s*:\s*(?:light\s+dark|dark\s+light)\b/gi;
const lightOnly = (css: string) =>
  css.replace(darkRules, (rule: string, scheme?: string) => {
    if (scheme) return /dark/i.test(scheme) ? "max-width: -1px" : "min-width: 0px";
    return /^color/i.test(rule) ? "color-scheme: light" : rule;
  });

export function epubSource(page: EpubPage, dark: boolean) {
  const styles =
    page.styles
      ?.map(
        ({ css, media }) =>
          `<style media="${lightOnly(media).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")}">${lightOnly(css)}</style>`,
      )
      .join("") ?? "";
  const attributes = [
    page.htmlAttrs,
    page.fixed && "data-fixed",
    page.imagePage && "data-image",
    page.narration?.length && "data-narration",
  ]
    .filter(Boolean)
    .join(" ");
  return previewHtml(template, {
    attributes,
    body: page.bodyAttrs ?? "",
    content: page.html,
    theme: dark ? "dark" : "light",
    css,
    styles,
  });
}

export function prepareEpubDocument(doc: Document) {
  // XHTML can contain nested links, which the HTML parser would split and truncate.
  for (const placeholder of doc.querySelectorAll("epub-nested-link")) {
    const link = doc.createElement("a");
    for (const { name, value } of placeholder.attributes) link.setAttribute(name, value);
    while (placeholder.firstChild) link.append(placeholder.firstChild);
    placeholder.replaceWith(link);
  }
  // HTML inserts tbody around direct rows. XHTML styles can target those rows as table children.
  for (const body of doc.querySelectorAll(
    "table[data-epub-direct-rows] > tbody:not([data-epub-authored])",
  )) {
    const rows = doc.createDocumentFragment();
    while (body.firstChild) rows.append(body.firstChild);
    body.replaceWith(rows);
  }
  const expressions = doc.getElementsByTagNameNS(mathNamespace, "mfenced");
  const fences = Array.from(expressions).flatMap((expression) => expandMathFences(doc, expression));
  // WebKit can drop a stretchy fence if the available math font lacks a glyph for it.
  const missing = fences.filter((fence) => fence.getBoundingClientRect().width === 0);
  for (const fence of missing) fence.setAttribute("stretchy", "false");
}

function expandMathFences(doc: Document, expression: Element) {
  const row = doc.createElementNS(mathNamespace, "mrow");
  for (const { name, value } of expression.attributes) row.setAttribute(name, value);
  const appendOperator = (
    target: Element,
    text: string,
    kind: "fence" | "separator",
    form: string,
  ) => {
    if (!text) return;
    const operator = doc.createElementNS(mathNamespace, "mo");
    operator.setAttribute(kind, "true");
    operator.setAttribute("form", form);
    operator.textContent = text;
    target.append(operator);
    return operator;
  };
  const open = (expression.getAttribute("open") ?? "(").replace(/[\t\n\r ]+/g, " ").trim();
  const close = (expression.getAttribute("close") ?? ")").replace(/[\t\n\r ]+/g, " ").trim();
  const separators = [...(expression.getAttribute("separators") ?? ",").replace(/[\t\n\r ]/g, "")];
  const opening = appendOperator(row, open, "fence", "prefix");
  const args = Array.from(expression.children);
  const contents = args.length > 1 ? doc.createElementNS(mathNamespace, "mrow") : row;
  for (const [index, child] of args.entries()) {
    const separator = separators[Math.min(index - 1, separators.length - 1)];
    if (separator) appendOperator(contents, separator, "separator", "infix");
    contents.append(child);
  }
  if (contents !== row) row.append(contents);
  const closing = appendOperator(row, close, "fence", "postfix");
  expression.replaceWith(row);
  return [opening, closing].filter((operator) => operator !== undefined);
}
