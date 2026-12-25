import { type DefaultTreeAdapterTypes, parse } from "parse5";

import pageEditBridge from "./pageEditBridge.js?raw";

type Element = DefaultTreeAdapterTypes.Element;
type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;

/** What the frame reports about the element the person clicked. */
export interface PageSelection {
  readonly tag: string;
  readonly text: string;
  readonly html: string;
  readonly editable: boolean;
  readonly rect: { readonly top: number; readonly left: number; readonly bottom: number };
}

export interface PageEdit {
  /** The element's place in the source, as `editableElements` counts them. */
  readonly id: number;
  readonly html: string;
}

export type PageMessage =
  | { readonly type: "select"; readonly selection: PageSelection | null }
  | { readonly type: "save" }
  /** Every edit so far, each time one changes. */
  | { readonly type: "edits"; readonly edits: ReadonlyArray<PageEdit> };

const MESSAGE_SOURCE = "t4-artifact-page";

export function readPageMessage(data: unknown): PageMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const message = data as {
    source?: unknown;
    type?: unknown;
    selection?: unknown;
    edits?: unknown;
  };
  if (message.source !== MESSAGE_SOURCE) return null;
  switch (message.type) {
    case "save":
      return { type: "save" };
    case "select":
      return { type: "select", selection: (message.selection as PageSelection | null) ?? null };
    case "edits":
      return Array.isArray(message.edits)
        ? {
            type: "edits",
            edits: message.edits.filter(
              (edit): edit is PageEdit =>
                Number.isInteger(edit?.id) && typeof edit?.html === "string",
            ),
          }
        : null;
    default:
      return null;
  }
}

// Text in these is part of the line around it, so a click edits the whole line.
const INLINE_TAGS = new Set([
  "a",
  "abbr",
  "b",
  "br",
  "cite",
  "code",
  "em",
  "i",
  "kbd",
  "mark",
  "q",
  "s",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "time",
  "u",
]);
const NEVER_EDITED = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "textarea",
  "title",
  "svg",
]);

const isElement = (node: ChildNode): node is Element => "tagName" in node;

const hasOwnText = (element: Element) =>
  element.childNodes.some(
    (node) => node.nodeName === "#text" && "value" in node && node.value.trim(),
  );

/**
 * Elements the page's own source gives text to, in document order. Text a script writes has no
 * place in the source, so it is not one of these.
 */
function editableElements(source: string): ReadonlyArray<Element> {
  const found: Array<Element> = [];
  const walk = (parent: ParentNode, insideText: boolean) => {
    for (const child of parent.childNodes) {
      if (!isElement(child) || NEVER_EDITED.has(child.tagName)) continue;
      const editable =
        child.sourceCodeLocation?.startTag !== undefined &&
        hasOwnText(child) &&
        !(insideText && INLINE_TAGS.has(child.tagName));
      if (editable) found.push(child);
      walk(child, insideText || editable);
    }
  };
  walk(parse(source, { sourceCodeLocationInfo: true }), false);
  return found;
}

interface Splice {
  readonly start: number;
  readonly end: number;
  readonly insert: string;
}

const splice = (source: string, splices: ReadonlyArray<Splice>) => {
  let result = "";
  let cursor = 0;
  for (const { start, end, insert } of splices.toSorted(
    (left, right) => left.start - right.start,
  )) {
    result += source.slice(cursor, start) + insert;
    cursor = end;
  }
  return result + source.slice(cursor);
};

/** Where a script runs before the page's own: right inside `<head>`, or before any content. */
function bridgeOffset(source: string): number {
  const document = parse(source, { sourceCodeLocationInfo: true });
  const html = document.childNodes.find(
    (node): node is Element => isElement(node) && node.tagName === "html",
  );
  const head = html?.childNodes.find(
    (node): node is Element => isElement(node) && node.tagName === "head",
  );
  const doctype = document.childNodes.find((node) => node.nodeName === "#documentType");
  return (
    head?.sourceCodeLocation?.startTag?.endOffset ??
    html?.sourceCodeLocation?.startTag?.endOffset ??
    doctype?.sourceCodeLocation?.endOffset ??
    0
  );
}

/** The page with its editable elements numbered and the editing script added. Shown, never saved. */
export function editablePage(source: string): string {
  const numbered = editableElements(source).map((element, id) => {
    const at = element.sourceCodeLocation!.startTag!.startOffset + 1 + element.tagName.length;
    return { start: at, end: at, insert: ` data-t4-edit="${id}"` };
  });
  const at = bridgeOffset(source);
  return splice(source, [
    { start: at, end: at, insert: `<script data-t4-bridge>${pageEditBridge}</script>` },
    ...numbered,
  ]);
}

/** Puts edited text back into the source. Everything the person did not touch stays as written. */
export function applyPageEdits(source: string, edits: ReadonlyArray<PageEdit>): string {
  const elements = editableElements(source);
  return splice(
    source,
    edits.flatMap(({ id, html }) => {
      const location = elements[id]?.sourceCodeLocation;
      if (location?.startTag === undefined) return [];
      return [
        {
          start: location.startTag.endOffset,
          // HTML lets `</p>` and `</li>` be left out; the element then ends where the next begins.
          end: location.endTag?.startOffset ?? location.endOffset,
          insert: html,
        },
      ];
    }),
  );
}
