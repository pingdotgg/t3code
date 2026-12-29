export interface ComposerTextSize {
  readonly height: number;
  /** The draft has the row above the controls to itself, instead of the slot between them. */
  readonly expanded: boolean;
  /** The inline slot's width when it was last measured, 0 before it ever was. */
  readonly inlineWidth: number;
}

/** The composer's text size after its input measured `draft` as `width` × `height` in a slot `viewWidth` wide. */
export function nextComposerTextSize(
  size: ComposerTextSize,
  measured: { readonly width: number; readonly height: number; readonly viewWidth: number },
  draft: string,
  metrics: {
    readonly lineHeight: number;
    readonly minMeasurableWidth: number;
    readonly expandedSuggestionHeight?: number;
  },
): ComposerTextSize {
  const { width, height, viewWidth } = measured;
  // A slot too narrow for a word wraps whatever is typed (it is unlaid-out, or squeezed by the
  // controls), so its height says nothing about the draft.
  const measurable = viewWidth >= metrics.minMeasurableWidth;
  // A draft's own line breaks need the room whatever the slot measures.
  const multiline = (measurable && height > metrics.lineHeight * 1.5) || draft.includes("\n");
  // A draft that fits the inline slot again collapses; measuring against that slot keeps the
  // wider row from bouncing it back and forth. A line break can expand the draft before the slot
  // was ever measured: then one line collapses, and the slot's own measure decides from there.
  const minimum = metrics.expandedSuggestionHeight ?? 0;
  const next = size.expanded
    ? {
        height: Math.max(height, minimum),
        expanded:
          draft !== "" &&
          (minimum > 0 ||
            multiline ||
            (size.inlineWidth > 0 && (width === 0 || width > size.inlineWidth - 8))),
        inlineWidth: size.inlineWidth,
      }
    : {
        height: measurable ? height : metrics.lineHeight,
        expanded: draft !== "" && multiline,
        inlineWidth: measurable ? viewWidth : size.inlineWidth,
      };
  return next.height === size.height &&
    next.expanded === size.expanded &&
    next.inlineWidth === size.inlineWidth
    ? size
    : next;
}
