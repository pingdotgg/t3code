import { Android, iOS } from "nitro-core";
import type { View } from "react-nitro-renderer/hybrids";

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
  /** This document's own link variants (pills, icons) as JSON, tried before the style's. */
  linksJson: string;
  /** Called when the content height changed without a prop change, such as an image loading. */
  setOnLayoutInvalidated(listener?: () => void): void;
  /** A link tapped or opened from its menu; without a listener, web links open in Safari. */
  setOnLinkPress(listener?: (url: string) => void): void;
  /** An image the renderer draws itself was tapped. */
  setOnImagePress(listener?: (url: string) => void): void;
  /** Pre-parses and pre-lays out a non-streaming document off the scroll critical path. */
  prewarm(markdown: string, styleJson: string, linksJson: string, width: number): void;
}
