import type { RestingComposerControlsMeasurement } from "../composerFooterLayout";

function inlineMarginWidth(style: CSSStyleDeclaration): number {
  return (
    (Number.parseFloat(style.marginInlineStart) || 0) +
    (Number.parseFloat(style.marginInlineEnd) || 0)
  );
}

function elementOuterWidth(element: HTMLElement): number {
  const width = element.getBoundingClientRect().width;
  if (width === 0) return 0;
  return width + inlineMarginWidth(getComputedStyle(element));
}

function providerModelPickerWidths(picker: HTMLElement): { natural: number; minimum: number } {
  const renderedWidth = picker.getBoundingClientRect().width;
  const style = getComputedStyle(picker);
  const margin = inlineMarginWidth(style);
  const minimum = (Number.parseFloat(style.minWidth) || 0) + margin;
  if (renderedWidth === 0) return { natural: 0, minimum };
  const label = picker.querySelector<HTMLElement>('[data-chat-provider-model-picker-label="true"]');
  const labelStyle = label ? getComputedStyle(label) : null;
  const labelIsCollapsed = label?.clientWidth === 0 && labelStyle?.flexGrow === "0";
  // A label with its own max width, such as a long model name, never grows past it.
  const labelMaxWidth = labelStyle ? Number.parseFloat(labelStyle.maxWidth) : Number.NaN;
  const hiddenLabelWidth =
    label && !labelIsCollapsed
      ? Math.max(
          0,
          Math.min(
            label.scrollWidth,
            Number.isFinite(labelMaxWidth) ? labelMaxWidth : Number.POSITIVE_INFINITY,
          ) - label.clientWidth,
        )
      : 0;
  const maxWidth = Number.parseFloat(style.maxWidth);
  const naturalWidth = Math.min(
    renderedWidth + hiddenLabelWidth,
    Number.isFinite(maxWidth) ? maxWidth : Number.POSITIVE_INFINITY,
  );
  return { natural: naturalWidth + margin, minimum };
}

function parentColumnGap(parent: HTMLElement, cache: Map<HTMLElement, number>): number {
  const cached = cache.get(parent);
  if (cached !== undefined) return cached;
  const gap = Number.parseFloat(getComputedStyle(parent).columnGap) || 0;
  cache.set(parent, gap);
  return gap;
}

function controlBlockWidths(
  block: HTMLElement,
  gapCache: Map<HTMLElement, number>,
): { natural: number; iconOnly: number } {
  const compact = block.dataset.composerBlockIconOnly === "true";
  let natural = elementOuterWidth(block);
  let iconOnly = natural;
  for (const label of block.querySelectorAll<HTMLElement>("[data-composer-control-label]")) {
    const labelStyle = getComputedStyle(label);
    const inFlow = labelStyle.position !== "absolute";
    // Phone sr-only clipping survives compact styles overriding the label width.
    if (!inFlow && (!compact || labelStyle.clip !== "auto")) continue;
    const labelWidth = label.scrollWidth;
    const renderedWidth = inFlow ? label.getBoundingClientRect().width : 0;
    const gap = parentColumnGap(label.parentElement!, gapCache);
    natural += labelWidth - renderedWidth + (inFlow ? 0 : gap);
    iconOnly -= renderedWidth + (inFlow ? gap : 0);
  }
  for (const icon of block.querySelectorAll<HTMLElement>("[data-composer-control-compact-icon]")) {
    const width = elementOuterWidth(icon);
    const gap = parentColumnGap(icon.parentElement!, gapCache);
    natural -= compact ? width + gap : 0;
    iconOnly += compact ? 0 : width + gap;
  }
  return { natural, iconOnly: Math.min(natural, iconOnly) };
}

/** Pure-DOM signature of the rendered resting controls, with zero layout reads. */
export function readRestingComposerControlsSignature(controls: HTMLElement): string | null {
  const picker = controls.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  const leadingControl =
    picker ?? controls.querySelector<HTMLElement>('[data-chat-provider-unavailable="true"]');
  if (!leadingControl) return null;
  const parts: string[] = [picker ? "p" : "u"];
  if (picker) {
    const pickerLabel = picker.querySelector<HTMLElement>(
      '[data-chat-provider-model-picker-label="true"]',
    );
    parts.push(
      pickerLabel ? `L:${pickerLabel.textContent ?? ""}` : `P:${picker.textContent ?? ""}`,
    );
  } else {
    parts.push(leadingControl.textContent ?? "");
  }
  parts.push(
    controls.querySelector("[data-resting-controls-separator]") ? "1" : "0",
    controls.querySelector("[data-resting-controls-overflow]") ? "1" : "0",
  );
  const blocks = controls.querySelectorAll<HTMLElement>("[data-resting-block]");
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index]!;
    parts.push(`B:${block.dataset.restingBlock ?? ""}`);
    const labels = block.querySelectorAll<HTMLElement>("[data-composer-control-label]");
    for (let labelIndex = 0; labelIndex < labels.length; labelIndex += 1) {
      parts.push(labels[labelIndex]!.textContent ?? "");
    }
    const icons = block.querySelectorAll("[data-composer-control-compact-icon]");
    parts.push(`I:${icons.length}`);
  }
  return parts.join("\0");
}

/** Measure independently of controls hidden by the previous render. */
export function measureRestingComposerControls(
  controls: HTMLElement,
): RestingComposerControlsMeasurement | null {
  const gap = Number.parseFloat(getComputedStyle(controls).columnGap) || 0;
  const picker = controls.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  const leadingControl =
    picker ?? controls.querySelector<HTMLElement>('[data-chat-provider-unavailable="true"]');
  if (!leadingControl) return null;
  const separator = controls.querySelector<HTMLElement>("[data-resting-controls-separator]");
  const separatorWidth = separator ? elementOuterWidth(separator) : 0;
  const overflow = controls.querySelector<HTMLElement>("[data-resting-controls-overflow]");
  const separatorAndGapWidth = separatorWidth > 0 ? separatorWidth + gap : 0;
  const gapCache = new Map<HTMLElement, number>();
  const blocks = Array.from(controls.querySelectorAll<HTMLElement>("[data-resting-block]"));
  const widths = blocks.map((block) => controlBlockWidths(block, gapCache));
  const leadingWidths = picker
    ? providerModelPickerWidths(picker)
    : (() => {
        const width = elementOuterWidth(leadingControl);
        return { natural: width, minimum: width };
      })();
  return {
    gap,
    naturalFixedWidth: leadingWidths.natural + separatorAndGapWidth,
    minimumFixedWidth: leadingWidths.minimum + separatorAndGapWidth,
    blockWidths: widths.map((width) => width.natural),
    iconOnlyBlockWidths: widths.map((width) => width.iconOnly),
    overflowWidth: overflow ? elementOuterWidth(overflow) : 0,
  };
}
