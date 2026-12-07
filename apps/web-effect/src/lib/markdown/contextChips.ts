import { parseComposerContextHref } from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";
import {
  CircleDashed,
  createElement,
  File as FileIcon,
  Image as ImageIcon,
  MessageCircle,
  MessagesSquare,
  MousePointerClick,
  Server,
  Terminal,
  Video,
  type IconNode,
} from "lucide";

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
  /** Drawn after the label, smaller, such as an attachment's size. */
  extra: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  ariaLabel: Schema.NullOr(Schema.String),
  pressable: Schema.Boolean,
  /** Drawn elsewhere, such as an audio file's player: the reference leaves the text. */
  hidden: Schema.Boolean,
  /** An image's minted URL, drawn as a thumbnail in place of the icon (apps/web ImageChipButton). */
  thumbnail: Schema.optional(Schema.String),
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
  unresolved: CircleDashed,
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
  return createElement(node, { width: "14", height: "14", "aria-hidden": "true" });
}

/** apps/web ImageChipButton's preview: the image at the text's size, its icon if it fails. */
function chipThumbnail(src: string, fallback: Element): HTMLImageElement {
  const img = document.createElement("img");
  img.src = src;
  img.alt = "";
  img.className = "size-[1em] shrink-0 self-center rounded-sm object-cover";
  img.dataset.contextChipThumbnail = "";
  img.addEventListener("error", () => img.replaceWith(fallback), { once: true });
  return img;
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
    element.dataset.markdownCopy = `${image ? "!" : ""}[${label}](${href})`;
    if (chip.pressable) element.dataset.contextChip = chip.contextId;
    if (chip.title !== null) element.title = chip.title;
    if (chip.ariaLabel !== null) element.setAttribute("aria-label", chip.ariaLabel);
    const text = document.createElement("span");
    text.className = CHIP_LABEL;
    text.dataset.slot = "context-chip-label";
    text.textContent = label;
    if (chip.extra !== null) {
      const extra = document.createElement("span");
      extra.className = "ms-[0.33em] text-3xs";
      extra.textContent = chip.extra;
      text.append(extra);
    }
    const icon = chipIcon(chip);
    element.append(chip.thumbnail === undefined ? icon : chipThumbnail(chip.thumbnail, icon), text);
    anchor.replaceWith(element);
  }
}

/** remark-breaks, as apps/web's user messages render: a soft line break is a `<br>`. */
export function breakSoftLines(node: Node) {
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  const texts: Array<Text> = [];
  for (let next = walker.nextNode(); next !== null; next = walker.nextNode()) {
    const inCode = (next.parentElement?.closest("pre, code") ?? null) !== null;
    if (next instanceof Text && next.data.includes("\n") && !inCode) texts.push(next);
  }
  for (const text of texts) {
    // A block's own closing line ending is not a break.
    const data = text.nextSibling === null ? text.data.replace(/\n+$/, "") : text.data;
    const lines = data.split("\n");
    // Line endings between blocks, outside any paragraph, are not soft breaks.
    if (lines.length === 1 || lines.every((line) => line.trim() === "")) continue;
    // A hard break's own line ending follows its <br>, and adds no second one.
    const afterHardBreak = lines[0] === "" && text.previousSibling?.nodeName === "BR";
    const parts = lines.flatMap((line, index) =>
      index === 0 || (index === 1 && afterHardBreak)
        ? [line]
        : [document.createElement("br"), line],
    );
    text.replaceWith(...parts.filter((part) => part !== ""));
  }
}
