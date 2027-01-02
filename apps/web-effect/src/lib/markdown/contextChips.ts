import { PullRequestContextMetadata } from "@t3tools/contracts/composerContext";
import { parseComposerContextHref } from "@t3tools/shared/composerContextReferences";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Schema from "effect/Schema";
import {
  CircleDashed,
  createElement,
  File as FileIcon,
  Film,
  Lock,
  Image as ImageIcon,
  MessageCircle,
  MessagesSquare,
  MousePointerClick,
  Paperclip,
  Server,
  Terminal,
  Video,
  type IconNode,
} from "lucide";

import { PULL_REQUEST_CHIP_ICONS } from "../../components/pullRequest/pullRequestContextChip.ts";
import { CHIP, CHIP_ACCENT, CHIP_LABEL } from "../../components/thread/userMessageParts.ts";
import { fileTypeIconStyle } from "../../ui/fileTypeIcon.ts";

/**
 * How a sent message's context reference draws inside its markdown, as apps/web's
 * renderContextReference chips. The owner resolves it; the markdown only draws it and reports
 * presses on a `pressable` one.
 */
export const MarkdownContextChip = Schema.Struct({
  contextId: Schema.String,
  /** The accent, a `CHIP_ACCENT` key. */
  kind: Schema.String,
  /** A `CHIP_ICON` key, `video` or `unresolved`; ignored with `fileIcon`. */
  icon: Schema.String,
  /** A path whose file-type icon the chip shows. */
  fileIcon: Schema.NullOr(Schema.String),
  /** Drawn in place of the link's text, such as an attachment's middle-truncated name. */
  displayLabel: Schema.optional(Schema.String),
  title: Schema.NullOr(Schema.String),
  ariaLabel: Schema.NullOr(Schema.String),
  pressable: Schema.Boolean,
  /** Drawn elsewhere, such as an audio file's player: the reference leaves the text. */
  hidden: Schema.Boolean,
  /** apps/web's PullRequestChip: the pull request a press opens and a rest shows the card of. */
  pullRequest: Schema.optional(PullRequestContextMetadata),
  /** apps/web's ThreadContextChip: the thread a rest shows the card of. */
  thread: Schema.optional(Schema.Struct({ environmentId: Schema.String, threadId: Schema.String })),
  /** What a copy of the chip carries in place of its link, as a saved key's full reference. */
  copyMarkdown: Schema.optional(Schema.String),
});
export type MarkdownContextChip = typeof MarkdownContextChip.Type;

// userMessageParts' CHIP_ICON, as lucide's DOM `createElement` takes them.
const ICONS: Readonly<Record<string, IconNode>> = {
  terminal: Terminal,
  image: ImageIcon,
  file: FileIcon,
  "review-comment": MessageCircle,
  "preview-annotation": MousePointerClick,
  element: MousePointerClick,
  thread: MessagesSquare,
  environment: Server,
  video: Video,
  film: Film,
  paperclip: Paperclip,
  lock: Lock,
  unresolved: CircleDashed,
  ...PULL_REQUEST_CHIP_ICONS,
};

let chipCount = 0;

function chipIcon(chip: MarkdownContextChip): Element {
  if (chip.fileIcon !== null) {
    const style = fileTypeIconStyle(chip.fileIcon, 14);
    if (style !== null) {
      const span = document.createElement("span");
      span.setAttribute("aria-hidden", "true");
      span.setAttribute("style", style);
      span.className = "inline-block shrink-0";
      return span;
    }
  }
  const node = ICONS[chip.fileIcon === null ? chip.icon : "file"] ?? FileIcon;
  return createElement(node, {
    width: "14",
    height: "14",
    "aria-hidden": "true",
    // apps/web's SavedSecretChip draws its lock green.
    ...(chip.icon === "lock" ? { class: "text-success" } : {}),
  });
}

/** A thread chip or link whose rest shows the thread's card; an empty machine is the message's. */
export function markThreadChip(
  element: HTMLElement,
  thread: { readonly environmentId: string; readonly threadId: string },
) {
  element.dataset.threadChip = thread.threadId;
  element.dataset.threadChipEnvironment = thread.environmentId;
}

/** Each `t3-context:` link in `node` becomes its chip; a link with no chip stays a link. */
export function drawContextChips(node: ParentNode, chips: ReadonlyArray<MarkdownContextChip>) {
  if (chips.length === 0) return;
  const byId = new Map(chips.map((chip) => [chip.contextId, chip]));
  // A reference written as an image (`![label](t3-context:…)`) draws as a chip too.
  for (const anchor of node.querySelectorAll("a[href^='t3-context:'], img[src^='t3-context:']")) {
    const image = anchor.tagName === "IMG";
    const href = anchor.getAttribute(image ? "src" : "href") ?? "";
    const parsed = parseComposerContextHref(href);
    const chip = parsed === null ? undefined : byId.get(parsed.contextId);
    if (chip === undefined) continue;
    if (chip.hidden) {
      anchor.remove();
      continue;
    }
    const label = (image ? anchor.getAttribute("alt") : anchor.textContent) ?? "";
    const element = chip.pressable
      ? Object.assign(document.createElement("button"), { type: "button" })
      : document.createElement("span");
    chipCount += 1;
    element.id = `t3-context-chip-${chipCount}`;
    element.className = `${CHIP} ${CHIP_ACCENT[chip.kind] ?? CHIP_ACCENT.unresolved}`;
    element.dataset.slot = "context-chip";
    element.dataset.threadFindIgnore = "";
    element.dataset.contextKind = chip.kind;
    element.dataset.markdownCopy = chip.copyMarkdown ?? `${image ? "!" : ""}[${label}](${href})`;
    if (chip.pressable) element.dataset.contextChip = chip.contextId;
    if (chip.pullRequest !== undefined) element.dataset.pullRequestChip = chip.contextId;
    if (chip.thread !== undefined) markThreadChip(element, chip.thread);
    if (chip.title !== null) element.title = chip.title;
    if (chip.ariaLabel !== null) element.setAttribute("aria-label", chip.ariaLabel);
    const text = document.createElement("span");
    text.className = CHIP_LABEL;
    text.dataset.slot = "context-chip-label";
    text.textContent = chip.displayLabel ?? label;
    const dir = chip.kind === "thread" ? textDirection(text.textContent) : undefined;
    if (dir !== undefined) text.dir = dir;
    element.append(chipIcon(chip), text);
    anchor.replaceWith(element);
  }
}

// apps/web wordsHast's CLOSES_PARAGRAPH: soft breaks stop at these.
const BLOCK_TAGS = new Set(
  "ADDRESS ARTICLE ASIDE BLOCKQUOTE CENTER DETAILS DIALOG DIR DIV DL FIELDSET FIGCAPTION FIGURE FOOTER FORM H1 H2 H3 H4 H5 H6 HEADER HGROUP HR LI LISTING MAIN MENU NAV OL P PLAINTEXT PRE SEARCH SECTION SUMMARY TABLE UL XMP DD DT".split(
    " ",
  ),
);

const isBlock = (node: Node | null) => node instanceof Element && BLOCK_TAGS.has(node.tagName);

/**
 * remark-breaks, as apps/web's wordsHast `breakLines`: a soft line break is a `<br>`, in Markdown's
 * paragraphs, list items and underlined headings. Raw HTML keeps its lines as written, as
 * remark-breaks never touched it: a Markdown paragraph has no attributes, Words marks its list
 * items with `data-sourcepos`, and `headings` is false when any `<h1>`/`<h2>` is raw HTML.
 */
export function breakSoftLines(root: ParentNode, headings: boolean) {
  for (const owner of root.querySelectorAll("p, li, h1, h2")) {
    const breaks =
      owner.tagName === "P"
        ? owner.getAttributeNames().every((name) => name === "data-sourcepos")
        : owner.tagName === "LI"
          ? owner.hasAttribute("data-sourcepos")
          : headings;
    if (breaks) breakLinesIn(owner);
  }
}

function breakLinesIn(container: Element) {
  // A copy: lines replace their text nodes as they break.
  for (const node of Array.from(container.childNodes)) {
    if (node instanceof Element) {
      if (node.tagName !== "CODE" && !isBlock(node) && !node.hasAttribute("data-markdown-math")) {
        breakLinesIn(node);
      }
      continue;
    }
    if (!(node instanceof Text) || !node.data.includes("\n")) continue;
    const inItem = container.tagName === "LI";
    // A hard break's own line ending follows its <br>; line endings around a list item's blocks
    // separate the blocks. Neither is a soft break.
    const afterHardBreak = node.previousSibling?.nodeName === "BR";
    const afterBlock = isBlock(node.previousSibling) || (inItem && node.previousSibling === null);
    const beforeBlock = isBlock(node.nextSibling) || (inItem && node.nextSibling === null);
    const lines = node.data.split("\n");
    const parts: Array<string | HTMLBRElement> = [lines[0] ?? ""];
    for (let index = 1; index < lines.length; index++) {
      const line = lines[index] ?? "";
      const breaksHere =
        !(index === 1 && lines[0] === "" && (afterHardBreak || afterBlock)) &&
        !(index === lines.length - 1 && line === "" && beforeBlock);
      const last = parts.length - 1;
      const before = parts[last];
      if (breaksHere) {
        if (typeof before === "string") parts[last] = before.replace(/[ \t]+$/, "");
        parts.push(document.createElement("br"), `\n${line}`);
      } else if (typeof before === "string") {
        parts[last] = `${before}\n${line}`;
      } else {
        parts.push(`\n${line}`);
      }
    }
    if (parts.length > 1) node.replaceWith(...parts.filter((part) => part !== ""));
  }
}
