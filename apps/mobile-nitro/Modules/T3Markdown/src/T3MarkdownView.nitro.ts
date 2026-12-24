import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/T3MarkdownView";

/** Markdown rendered by the enriched-markdown fork's native renderer, sized to its content. */
@iOS({ language: "swift", implementation: { className: "HybridT3MarkdownView" } })
@Android({ language: "kotlin", implementation: { className: "HybridT3MarkdownView" } })
export declare class T3MarkdownView extends View {
  public constructor();
  markdown: string;
  /** Flat StyleConfig keys such as `paragraphFontSize`; colors as `#RRGGBB[AA]`. */
  styleJson: string;
  /** Holds back unfinished blocks (a table row still arriving) until they complete. */
  streaming: boolean;
  /**
   * This document's own link variants (labels, icons) as JSON, tried before the style's. An entry
   * `{ textLinkPattern }` is a regex whose matches in plain text become links to the matched text.
   */
  linksJson: string;
  /** Sizes the view to its text when offered more width than it needs (a chat bubble). */
  hugsContent: boolean;
  /** `$…$` stays as typed instead of being typeset as math (a user's own message). */
  literalMath: boolean;
  /** Closed formulas in the prepared source for Android's line-based renderer. iOS parses them with md4c. */
  mathJson: string;
  /** Stable identity of this part of a reply across recycled timeline rows. */
  mathScrollKey: string;
  /** A line break inside a paragraph stays a line break, as typed (a user's own message). */
  preserveSoftBreaks: boolean;
  /**
   * Long-press menus of this document's links as JSON (`[{ url, items: [{ id, label, icon?,
   * disabled? }] }]`, `icon` an SF Symbol). A link without one gets Open, Copy and Share.
   */
  linkMenusJson: string;
  /** Active block slot heights as JSON (`{ [slotId]: heightPt }`); empty string disables slots. */
  blockSlotsJson: string;
  /** Called when the content height changed without a prop change, such as an image loading. */
  setOnLayoutInvalidated(listener?: () => void): void;
  /** A link tapped, or opened from the default menu; without a listener, web links open in Safari. */
  setOnLinkPress(listener?: (url: string) => void): void;
  /** An item of a link's own long-press menu (`linkMenusJson`) was chosen. */
  setOnLinkMenuAction(listener?: (url: string, id: string) => void): void;
  citationText(): string;
  setOnCite(label: string, listener?: (text: string, start: number, end: number) => void): void;
  /** An image the renderer draws itself was tapped. */
  setOnImagePress(listener?: (url: string) => void): void;
  /** A GFM task-list checkbox was toggled. */
  setOnTaskListItemPress(listener?: (index: number, checked: boolean, text: string) => void): void;
  /** Block slot frames as JSON (`[{ id, y, height }]`) whenever laid out slots change. */
  setOnBlockSlotsLayout(listener?: (layoutJson: string) => void): void;
  /** Pre-parses and pre-lays out a non-streaming document off the scroll critical path. */
  prewarm(
    markdown: string,
    styleJson: string,
    linksJson: string,
    width: number,
    mathJson: string,
  ): void;
}
