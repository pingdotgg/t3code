import { decodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import { nativeMarkdown } from "../lib/nativeMarkdownStream";
import * as Haptics from "expo-haptics";
import {
  markdownReferenceDefinitions,
  markdownTaskItemCount,
  splitMarkdownAlignment,
  withReferenceDefinitions,
} from "../lib/markdownDocument";
import { MarkdownImageAlignContext } from "../features/threads/ThreadMarkdownImage";
import { useGT } from "gt-react-native";
import {
  isValidElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { Platform, Share, StyleSheet, useWindowDimensions, View } from "react-native";
import {
  EnrichedMarkdownText,
  type AccessibilityLabels,
  type HighlightLayoutEvent,
  type HighlightRect,
  type MarkdownCodeBlock,
  type MarkdownImageBlock,
  type MarkdownLinkOccurrence,
  type MarkdownStyle,
  type RenderedTextBlock,
  type RenderedTextChangeEvent,
  type SelectionCopyEvent,
  type TextHighlight,
  type TextPressEvent,
  type TextSelectionMenuConfig,
} from "react-native-enriched-markdown";
import { codeFenceRenderer } from "./codeBlockMarkdown";
import { HighlightedCodeBlock } from "./HighlightedCodeBlock";
import { MermaidCodeBlock } from "./MermaidCodeBlock";
import type { SelectableMarkdownTextProps } from "./SelectableMarkdownText.types";

import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { Menu } from "../components/ui/Menu";
import { markdownWithWholeDisplayMath } from "@t3tools/shared/markdownDisplayMath";
import { inlineCodeFileLinkRegexFor } from "@t3tools/shared/markdownLinks";
import { useEnrichedLinkVariants } from "./useEnrichedLinkVariants";
import { useMissingInlineCodeFiles } from "./useMissingInlineCodeFiles";
import { useRetryingImageSource } from "./useRetryingImageSource";
import * as Dialog from "../components/ui/Dialog";
import { attachComposerContextClipboard } from "../lib/composerContextClipboard";
import { notifyClipboardWriteStart } from "../lib/clipboardWriteObserver";
import { writeCopiedSelectionComposerContext } from "./selectionCopyComposerContext";
import { canWriteClipboard } from "../lib/clipboardWriteAccess";
import { copyTextWithHaptic } from "../lib/copyTextWithHaptic";
import type { HighlightScheme } from "../lib/highlights";
import {
  enrichedTextLinkRegex,
  enrichedModelDetails,
  enrichedModelReference,
  enrichedLinkVariantPattern,
} from "../lib/enrichedLinkPresentation";

function enrichedStyle(
  style: SelectableMarkdownTextProps["textStyle"],
  dark: boolean,
  fontScale: number,
  textAlign?: SelectableMarkdownTextProps["textAlign"],
): MarkdownStyle {
  const monospace = style.monoFontFamily;
  // The system family bolds only by weight, and Android bolds fallback glyphs only at a bold weight (app.config.ts).
  const boldFontWeight = "bold";
  // Keep the radius modest: iOS clips square table-cell borders without stroking the corner arcs.
  const block = {
    marginTop: 4,
    marginBottom: 12,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: style.dividerColor,
  };
  const body = {
    color: style.color,
    fontFamily: style.fontFamily,
    fontSize: style.fontSize,
    lineHeight: style.lineHeight,
    marginTop: 0,
    marginBottom: 8,
  };
  const aligned = textAlign ? { textAlign } : undefined;
  const heading = (level: number) => {
    const fontSize = style.headingFontSizes?.[level - 1] ?? style.fontSize * (1.6 - level * 0.1);
    return {
      ...body,
      ...aligned,
      color: style.strongColor,
      fontFamily: style.headingFontFamily,
      fontWeight: boldFontWeight,
      fontSize,
      lineHeight: fontSize * 1.35,
      marginTop: 8,
    };
  };
  return {
    paragraph: aligned ? { ...body, ...aligned } : body,
    math: {
      fontSize: style.fontSize,
      color: style.color,
      backgroundColor: "transparent",
      padding: 8,
      marginTop: 4,
      marginBottom: 12,
    },
    inlineMath: { color: style.color },
    h1: heading(1),
    h2: heading(2),
    h3: heading(3),
    h4: heading(4),
    h5: heading(5),
    h6: heading(6),
    strong: {
      color: style.strongColor,
      fontFamily: style.boldFontFamily,
      fontWeight: boldFontWeight,
    },
    link: { color: style.linkColor, underline: true },
    code: {
      fontFamily: monospace,
      color: style.inlineCodeColor,
      backgroundColor: "transparent",
      borderColor: "transparent",
      fontSize: style.fontSize * 0.9,
    },
    codeBlock: {
      ...body,
      color: style.codeColor,
      backgroundColor: style.codeBlockBackgroundColor,
      fontFamily: monospace,
      fontSize: style.fontSize * 0.9,
      ...block,
      padding: 12,
      syntaxColors: dark
        ? {
            keyword: "#ff7b72",
            string: "#a5d6ff",
            number: "#79c0ff",
            constant: "#79c0ff",
            comment: "#8b949e",
            function: "#d2a8ff",
            type: "#ffa657",
            property: "#79c0ff",
            tag: "#7ee787",
            attribute: "#79c0ff",
          }
        : {
            keyword: "#cf222e",
            string: "#0a3069",
            number: "#0550ae",
            constant: "#0550ae",
            comment: "#6e7781",
            function: "#8250df",
            type: "#953800",
            property: "#0550ae",
            tag: "#116329",
            attribute: "#0550ae",
          },
    },
    blockquote: {
      ...body,
      color: style.mutedColor,
      backgroundColor: "transparent",
      borderColor: style.quoteMarkerColor,
      borderWidth: 2,
      gapWidth: 12,
    },
    list: {
      ...body,
      bulletColor: style.mutedColor,
      markerColor: style.mutedColor,
      // The bullet is centred on the gap's edge and scales with the system text size; the gap must too.
      gapWidth: 12 * fontScale,
    },
    thematicBreak: { color: style.dividerColor, height: 1, marginTop: 8, marginBottom: 8 },
    table: {
      ...body,
      ...block,
      headerFontFamily: style.boldFontFamily,
      headerTextColor: style.strongColor,
      headerBackgroundColor: style.codeBlockBackgroundColor,
      rowEvenBackgroundColor: "transparent",
      rowOddBackgroundColor: "transparent",
      cellPaddingHorizontal: 10,
      cellPaddingVertical: 7,
    },
    taskList: {
      checkedColor: style.linkColor,
      checkedTextColor: style.color,
      borderColor: style.mutedColor,
      checkedStrikethrough: false,
    },
  };
}

/**
 * Diagram and math fences, as web draws them, and code enriched-markdown cannot colour.
 * Diagrams and math stay native until the library reports them complete; fallback code keeps one block throughout.
 */
function codeBlockElement(
  block: MarkdownCodeBlock,
  textStyle: SelectableMarkdownTextProps["textStyle"],
  markdownStyle: MarkdownStyle,
  mathRenderingEnabled: boolean,
  scheme: HighlightScheme,
  accessibilityLabels: AccessibilityLabels,
  selectionMenuConfig: TextSelectionMenuConfig,
): ReactElement | undefined {
  const renderer = codeFenceRenderer(block.language, mathRenderingEnabled);
  if (renderer.kind === "mermaid") {
    return block.isComplete ? (
      <MermaidCodeBlock code={block.code} textStyle={textStyle} />
    ) : undefined;
  }
  if (renderer.kind === "math") {
    return block.isComplete ? (
      <EnrichedMarkdownText
        // A blank line would end the paragraph, and so the math, early.
        markdown={markdownWithWholeDisplayMath(
          `$$\n${block.code.replace(/\n\s*\n/g, "\n").trim()}\n$$`,
          true,
        )}
        markdownStyle={markdownStyle}
        md4cFlags={{ latexMath: true }}
        containerStyle={{ flexShrink: 1, minWidth: 0 }}
        flavor="github"
        selectable
        selectionColor={textStyle.selectionColor}
        selectionHandleColor={textStyle.selectionHandleColor}
        onSelectionCopy={notifyClipboardWriteStart}
        accessibilityLabels={accessibilityLabels}
        selectionMenuConfig={selectionMenuConfig}
      />
    ) : undefined;
  }
  if (renderer.kind === "highlight" && markdownStyle.codeBlock) {
    return (
      <HighlightedCodeBlock
        code={block.code}
        fence={block.language}
        language={renderer.language}
        complete={block.isComplete}
        scheme={scheme}
        textStyle={textStyle}
        codeStyle={markdownStyle.codeBlock}
      />
    );
  }
  return undefined;
}

type AlignmentSegment = ReturnType<typeof splitMarkdownAlignment>[number];
type SegmentTextRange = { readonly base: number; readonly length: number };
type SegmentHighlights = {
  readonly highlights: ReadonlyArray<TextHighlight>;
  readonly docIndices: ReadonlyArray<number>;
};

const EMPTY_SEGMENT_HIGHLIGHTS: SegmentHighlights = { highlights: [], docIndices: [] };

function aggregateRenderedSegments(
  segments: ReadonlyArray<AlignmentSegment>,
  renderedByOffset: ReadonlyMap<number, RenderedTextChangeEvent>,
): {
  readonly event: RenderedTextChangeEvent;
  readonly offsets: Map<number, SegmentTextRange>;
} {
  let text = "";
  const blocks: RenderedTextBlock[] = [];
  const offsets = new Map<number, SegmentTextRange>();
  for (const segment of segments) {
    const entry = renderedByOffset.get(segment.sourceOffset);
    if (!entry || entry.text.length === 0) continue;
    const base = text.length === 0 ? 0 : text.length + 1;
    text = text.length === 0 ? entry.text : `${text}\n${entry.text}`;
    offsets.set(segment.sourceOffset, { base, length: entry.text.length });
    for (const block of entry.blocks) {
      blocks.push({ start: base + block.start, end: base + block.end, kind: block.kind });
    }
  }
  return { event: { text, blocks }, offsets };
}

function sameSegmentOffsets(
  a: ReadonlyMap<number, SegmentTextRange>,
  b: ReadonlyMap<number, SegmentTextRange>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    const other = b.get(key);
    if (!other || other.base !== value.base || other.length !== value.length) return false;
  }
  return true;
}

function segmentTaskOffsets(segments: ReadonlyArray<AlignmentSegment>): ReadonlyArray<number> {
  const offsets: number[] = [];
  let total = 0;
  for (const segment of segments) {
    offsets.push(total);
    total += markdownTaskItemCount(segment.markdown);
  }
  return offsets;
}

function sliceSegmentHighlights(
  segments: ReadonlyArray<AlignmentSegment>,
  segmentOffsets: ReadonlyMap<number, SegmentTextRange>,
  highlights: ReadonlyArray<TextHighlight> | undefined,
): ReadonlyArray<SegmentHighlights> {
  if (!highlights?.length) return segments.map(() => EMPTY_SEGMENT_HIGHLIGHTS);
  return segments.map((segment) => {
    const range = segmentOffsets.get(segment.sourceOffset);
    if (!range || range.length === 0) return EMPTY_SEGMENT_HIGHLIGHTS;
    const local: TextHighlight[] = [];
    const docIndices: number[] = [];
    highlights.forEach((highlight, docIndex) => {
      const start = Math.max(highlight.start, range.base) - range.base;
      const end = Math.min(highlight.end, range.base + range.length) - range.base;
      if (start < end) {
        local.push({ ...highlight, start, end });
        docIndices.push(docIndex);
      }
    });
    return local.length > 0 ? { highlights: local, docIndices } : EMPTY_SEGMENT_HIGHLIGHTS;
  });
}

function pruneStaleOffsets(map: Map<number, unknown>, activeOffsets: ReadonlySet<number>): boolean {
  let removed = false;
  for (const key of map.keys()) {
    if (!activeOffsets.has(key)) {
      map.delete(key);
      removed = true;
    }
  }
  return removed;
}

function collectHighlightLayout(
  segments: ReadonlyArray<AlignmentSegment>,
  segmentHighlights: ReadonlyArray<SegmentHighlights>,
  segmentRects: ReadonlyMap<number, ReadonlyArray<HighlightRect>>,
  segmentLayouts: ReadonlyMap<number, { readonly x: number; readonly y: number }>,
): HighlightLayoutEvent {
  const highlights: HighlightRect[] = [];
  segments.forEach((segment, index) => {
    const { docIndices } = segmentHighlights[index]!;
    const rects = segmentRects.get(segment.sourceOffset);
    if (!rects?.length) return;
    const layout = segmentLayouts.get(segment.sourceOffset);
    const dx = layout?.x ?? 0;
    const dy = layout?.y ?? 0;
    for (const rect of rects) {
      // A segment can still hold rects for highlights that have since moved to another segment.
      const docIndex = docIndices[rect.index];
      if (docIndex === undefined) continue;
      highlights.push({ ...rect, index: docIndex, x: rect.x + dx, y: rect.y + dy });
    }
  });
  highlights.sort((a, b) => a.index - b.index);
  return { highlights };
}

export function MobileEnrichedMarkdownText(props: SelectableMarkdownTextProps) {
  const segments = useMemo(() => splitMarkdownAlignment(props.markdown), [props.markdown]);
  if (segments.length === 1) {
    return <EnrichedMarkdownBlock {...props} textAlign={segments[0]!.align ?? props.textAlign} />;
  }
  return <SegmentedEnrichedMarkdownText {...props} segments={segments} />;
}

function SegmentedEnrichedMarkdownText(
  props: SelectableMarkdownTextProps & { readonly segments: ReadonlyArray<AlignmentSegment> },
) {
  const { segments, highlights, onRenderedTextChange, onHighlightLayout, ...blockProps } = props;
  const definitions = useMemo(() => markdownReferenceDefinitions(props.markdown), [props.markdown]);
  const taskOffsets = useMemo(
    () => (props.onTaskListItemPress ? segmentTaskOffsets(segments) : undefined),
    [segments, props.onTaskListItemPress],
  );

  const trackRenderedText =
    onRenderedTextChange !== undefined ||
    highlights !== undefined ||
    props.onTextPress !== undefined;
  const renderedRef = useRef<Map<number, RenderedTextChangeEvent>>(new Map());
  const lastOffsetsRef = useRef<ReadonlyMap<number, SegmentTextRange>>(new Map());
  const segmentLayoutsRef = useRef<Map<number, { readonly x: number; readonly y: number }>>(
    new Map(),
  );
  const segmentRectsRef = useRef<Map<number, ReadonlyArray<HighlightRect>>>(new Map());
  const [segmentOffsets, setSegmentOffsets] = useState<ReadonlyMap<number, SegmentTextRange>>(
    () => new Map(),
  );

  const segmentHighlights = useMemo(
    () => sliceSegmentHighlights(segments, segmentOffsets, highlights),
    [segments, segmentOffsets, highlights],
  );

  const emitHighlightLayout = () => {
    if (!onHighlightLayout) return;
    onHighlightLayout(
      collectHighlightLayout(
        segments,
        segmentHighlights,
        segmentRectsRef.current,
        segmentLayoutsRef.current,
      ),
    );
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- unchanged native blocks do not re-emit rendered text when sibling segments unmount
  useEffect(() => {
    const activeOffsets = new Set(segments.map((segment) => segment.sourceOffset));
    const prunedRendered = pruneStaleOffsets(renderedRef.current, activeOffsets);
    pruneStaleOffsets(segmentLayoutsRef.current, activeOffsets);
    const prunedRects = pruneStaleOffsets(segmentRectsRef.current, activeOffsets);
    if (!prunedRendered && !prunedRects) return;
    let nextOffsets = lastOffsetsRef.current;
    if (prunedRendered && trackRenderedText) {
      const aggregated = aggregateRenderedSegments(segments, renderedRef.current);
      if (!sameSegmentOffsets(lastOffsetsRef.current, aggregated.offsets)) {
        lastOffsetsRef.current = aggregated.offsets;
        nextOffsets = aggregated.offsets;
        setSegmentOffsets(aggregated.offsets);
        onRenderedTextChange?.(aggregated.event);
      }
    }
    if (prunedRects && onHighlightLayout) {
      const nextHighlights = sliceSegmentHighlights(segments, nextOffsets, highlights);
      onHighlightLayout(
        collectHighlightLayout(
          segments,
          nextHighlights,
          segmentRectsRef.current,
          segmentLayoutsRef.current,
        ),
      );
    }
  }, [
    segments,
    trackRenderedText,
    highlights,
    onRenderedTextChange,
    onHighlightLayout,
    renderedRef,
    segmentLayoutsRef,
    segmentRectsRef,
    lastOffsetsRef,
  ]);

  const handleRenderedTextChange = (sourceOffset: number, event: RenderedTextChangeEvent) => {
    renderedRef.current.set(sourceOffset, event);
    const activeOffsets = new Set(segments.map((segment) => segment.sourceOffset));
    pruneStaleOffsets(renderedRef.current, activeOffsets);
    pruneStaleOffsets(segmentLayoutsRef.current, activeOffsets);
    pruneStaleOffsets(segmentRectsRef.current, activeOffsets);
    const aggregated = aggregateRenderedSegments(segments, renderedRef.current);
    lastOffsetsRef.current = aggregated.offsets;
    setSegmentOffsets((prev) =>
      sameSegmentOffsets(prev, aggregated.offsets) ? prev : aggregated.offsets,
    );
    onRenderedTextChange?.(aggregated.event);
  };

  const handleTextPress = (sourceOffset: number, tap: TextPressEvent) => {
    if (!props.onTextPress) return;
    const entry = renderedRef.current.get(sourceOffset);
    const aggregated = aggregateRenderedSegments(segments, renderedRef.current);
    const range = aggregated.offsets.get(sourceOffset);
    if (entry && range) {
      const localBlock = entry.blocks.find(
        (block) => entry.text.slice(block.start, block.end) === tap.text,
      );
      const localStart = localBlock ? localBlock.start : entry.text.indexOf(tap.text);
      if (localStart !== -1) {
        props.onTextPress({
          text: aggregated.event.text,
          index: range.base + localStart + tap.index,
        });
        return;
      }
    }
    props.onTextPress(tap);
  };

  const handleHighlightLayout = (sourceOffset: number, event: HighlightLayoutEvent) => {
    if (event.highlights.length > 0) segmentRectsRef.current.set(sourceOffset, event.highlights);
    else segmentRectsRef.current.delete(sourceOffset);
    emitHighlightLayout();
  };

  return (
    <View
      style={{
        flexShrink: 1,
        minWidth: 0,
        marginTop: props.marginTop,
        marginBottom: props.marginBottom,
      }}
    >
      {segments.map((segment, index) => {
        const localHighlights = segmentHighlights[index]!;
        return (
          <View
            key={segment.sourceOffset}
            style={{ flexShrink: 1, minWidth: 0 }}
            onLayout={
              props.onHighlightLayout
                ? (event) => {
                    const { x, y } = event.nativeEvent.layout;
                    const prev = segmentLayoutsRef.current.get(segment.sourceOffset);
                    if (prev?.x === x && prev?.y === y) return;
                    segmentLayoutsRef.current.set(segment.sourceOffset, { x, y });
                    if (segmentRectsRef.current.get(segment.sourceOffset)?.length) {
                      emitHighlightLayout();
                    }
                  }
                : undefined
            }
          >
            <EnrichedMarkdownBlock
              {...blockProps}
              marginTop={undefined}
              marginBottom={undefined}
              markdown={withReferenceDefinitions(segment.markdown, definitions)}
              textAlign={segment.align ?? props.textAlign}
              highlights={props.highlights ? localHighlights.highlights : undefined}
              onRenderedTextChange={
                trackRenderedText
                  ? (event) => handleRenderedTextChange(segment.sourceOffset, event)
                  : undefined
              }
              onTextPress={
                props.onTextPress ? (tap) => handleTextPress(segment.sourceOffset, tap) : undefined
              }
              onHighlightLayout={
                props.onHighlightLayout
                  ? (event) => handleHighlightLayout(segment.sourceOffset, event)
                  : undefined
              }
              onTaskListItemPress={
                props.onTaskListItemPress
                  ? (event) =>
                      props.onTaskListItemPress?.({
                        ...event,
                        index: event.index + (taskOffsets?.[index] ?? 0),
                      })
                  : undefined
              }
            />
          </View>
        );
      })}
    </View>
  );
}

function EnrichedMarkdownBlock(props: SelectableMarkdownTextProps) {
  const { renderImage, resolveImageSource, fileEmbedLabel } = props;
  const gt = useGT();
  const { themeAppearance, mathRenderingEnabled } = useAppearancePreferences();
  const mathEnabled = mathRenderingEnabled && !props.userMessage;
  // The library fills in {n}, {content} and {speech} itself when VoiceOver or TalkBack speaks.
  const accessibilityLabels = useMemo<AccessibilityLabels>(
    () => ({
      list: {
        bulletPoint: gt`Bullet point`,
        nestedBulletPoint: gt`Nested bullet point`,
        orderedItem: gt`List item ${{ n: "{n}" }}`,
        nestedOrderedItem: gt`Nested list item ${{ n: "{n}" }}`,
      },
      blockquote: { quote: gt`Blockquote`, nestedQuote: gt`Nested blockquote` },
      table: { row: gt`Row ${{ n: "{n}" }}: ${{ content: "{content}" }}` },
      math: { equation: gt`Math: ${{ speech: "{speech}" }}` },
      codeBlock: { wrap: gt`Wrap lines`, unwrap: gt`Disable line wrap` },
      rotor: {
        headings: gt({ context: "screen reader rotor category" })`Headings`,
        links: gt({ context: "screen reader rotor category" })`Links`,
        images: gt({ context: "screen reader rotor category" })`Images`,
      },
    }),
    [gt],
  );
  // The library's built-in selection menu items default to English labels.
  const selectionMenuConfig = useMemo<TextSelectionMenuConfig>(
    () => ({
      copy: { label: gt({ context: "verb" })`Copy` },
      copyAsMarkdown: { label: gt`Copy as Markdown` },
      copyImageUrl: {
        label: gt`Copy Image URL`,
        pluralLabels: { other: gt`Copy ${{ count: "{count}" }} Image URLs` },
      },
    }),
    [gt],
  );
  const { windowsDrivePaths, fileEnvironmentId, fileThread, localFileLinks = true } = props;
  const missingFiles = useMissingInlineCodeFiles(
    localFileLinks ? (fileEnvironmentId ?? null) : null,
    props.markdown,
    fileThread,
  );
  const { markdown, fileHrefs } = useMemo(
    () =>
      nativeMarkdown(props.markdown, {
        fileLink: localFileLinks
          ? inlineCodeFileLinkRegexFor(windowsDrivePaths, missingFiles)
          : undefined,
        math: mathEnabled,
        fileEmbedLabel,
      }),
    [props.markdown, fileEmbedLabel, mathEnabled, windowsDrivePaths, missingFiles, localFileLinks],
  );
  const [parsedLinkUrls, setParsedLinkUrls] = useState<ReadonlyArray<string>>([]);
  const onLinksChange = (links: MarkdownLinkOccurrence[]) => {
    const urls = [...new Set(links.map((link) => link.url))];
    setParsedLinkUrls((previous) =>
      previous.length === urls.length && previous.every((url, index) => url === urls[index])
        ? previous
        : urls,
    );
  };
  const textLinkRegex = useMemo(
    () => enrichedTextLinkRegex(props.skills, props.models),
    [props.skills, props.models],
  );
  // Recognized text links are added as the text is drawn, so
  // onLinksChange never reports them. Joined so a streaming tick keeps the value.
  const textLinkKey = useMemo(
    () =>
      textLinkRegex
        ? [...new Set(markdown.match(new RegExp(textLinkRegex.source, "gu")) ?? [])].join("\n")
        : "",
    [markdown, textLinkRegex],
  );
  const linkUrls = textLinkKey
    ? [...new Set([...parsedLinkUrls, ...textLinkKey.split("\n")])]
    : parsedLinkUrls;
  const { linkVariants, linkPillContent } = useEnrichedLinkVariants(linkUrls, props, fileHrefs);
  const linkRecognition = useMemo(() => ({ text: textLinkRegex ?? undefined }), [textLinkRegex]);
  const [activeMenu, setActiveMenu] = useState<{
    url: string;
    menu: NonNullable<ReturnType<NonNullable<typeof props.fileContextMenu>>>;
  } | null>(null);
  const { fileContextMenu, onFileContextMenuAction } = props;
  const onLinkPress = (url: string) => {
    const model = enrichedModelReference(url, props.models);
    if (model) {
      Dialog.alert(model.label, enrichedModelDetails(model));
      return;
    }
    (fileHrefs.has(url) ? (props.onImagePress ?? props.onLinkPress) : props.onLinkPress)?.(url);
  };
  const modelContextMenu = (url: string) => {
    const model = enrichedModelReference(url, props.models);
    return model
      ? {
          title: model.label,
          actions: [
            { id: "enriched-copy-link", title: gt`Copy model reference` },
            { id: "enriched-share-link", title: gt`Share model reference` },
          ],
        }
      : undefined;
  };
  const performMenuAction = (url: string, actionId: string) => {
    if (actionId === "enriched-open-link") onLinkPress(url);
    else if (actionId === "enriched-copy-link") copyTextWithHaptic(url);
    else if (actionId === "enriched-share-link") void Share.share({ message: url });
    else onFileContextMenuAction?.(url, actionId);
  };
  const linkContextMenuItems =
    Platform.OS === "ios" && (fileContextMenu || props.onLinkPress || props.onImagePress)
      ? Object.fromEntries(
          linkUrls.map((url) => {
            const menu = modelContextMenu(url) ??
              fileContextMenu?.(url) ?? {
                title: url,
                actions: [
                  { id: "enriched-open-link", title: gt`Open link` },
                  { id: "enriched-copy-link", title: gt`Copy link` },
                  { id: "enriched-share-link", title: gt`Share link` },
                ],
              };
            return [
              enrichedLinkVariantPattern(url),
              menu.actions.map((action) => ({
                text: action.title,
                disabled: "disabled" in action && action.disabled,
                onPress: () => performMenuAction(url, action.id),
              })),
            ];
          }),
        )
      : undefined;
  const contextClipboardFragment = useMemo(
    () => decodeComposerContextFragment(props.contextClipboardFragment),
    [props.contextClipboardFragment],
  );
  // The native code block has already tried to write the clipboard when this fires.
  const onCodeBlockCopy = () => {
    notifyClipboardWriteStart();
    if (!canWriteClipboard()) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
  };
  const onSelectionCopy = (event: SelectionCopyEvent) => {
    notifyClipboardWriteStart();
    if (contextClipboardFragment) {
      writeCopiedSelectionComposerContext(
        event,
        contextClipboardFragment,
        attachComposerContextClipboard,
      );
    }
  };
  const { fontScale } = useWindowDimensions();
  const baseMarkdownStyle = useMemo(
    () => enrichedStyle(props.textStyle, themeAppearance === "dark", fontScale, props.textAlign),
    [props.textStyle, props.textAlign, themeAppearance, fontScale],
  );
  // Link variants change as a message streams. The code renderer reads only the base style, so
  // it stays the same function and the library keeps its rendered blocks.
  const markdownStyle = useMemo(
    () => ({ ...baseMarkdownStyle, linkVariants }),
    [baseMarkdownStyle, linkVariants],
  );
  const renderers = {
    image: renderImage
      ? (block: MarkdownImageBlock) => {
          const element = renderImage({
            href: block.url,
            alt: block.altText || null,
            title: block.title || null,
          });
          return isValidElement(element) ? element : undefined;
        }
      : undefined,
    code: (block: MarkdownCodeBlock) =>
      codeBlockElement(
        block,
        props.textStyle,
        baseMarkdownStyle,
        mathEnabled,
        themeAppearance,
        accessibilityLabels,
        selectionMenuConfig,
      ),
  };
  const resolveNativeImageSource = useRetryingImageSource(resolveImageSource);
  const renderMarkdown = (openAndroidMenu?: () => void) => {
    const onLinkLongPress =
      Platform.OS === "android" && props.fileContextMenu
        ? ({ url }: { url: string }) => {
            const menu = modelContextMenu(url) ??
              props.fileContextMenu?.(url) ?? {
                title: url,
                actions: [
                  { id: "enriched-open-link", title: gt`Open link` },
                  { id: "enriched-copy-link", title: gt`Copy link` },
                ],
              };
            setActiveMenu({ url, menu });
            openAndroidMenu?.();
          }
        : undefined;

    const content = (
      <View
        style={{
          flexShrink: 1,
          minWidth: 0,
          marginTop: props.marginTop,
          marginBottom: props.marginBottom,
        }}
      >
        <EnrichedMarkdownText
          markdown={markdown}
          markdownStyle={markdownStyle}
          writingDirection={props.writingDirection}
          onLinksChange={onLinksChange}
          renderers={renderers}
          resolveImageSource={resolveNativeImageSource}
          onImagePress={
            props.onImagePress || props.onLinkPress
              ? ({ url }) => (props.onImagePress ?? props.onLinkPress)?.(url)
              : undefined
          }
          linkRecognition={linkRecognition}
          containerStyle={{ flexShrink: 1, minWidth: 0 }}
          flavor="github"
          selectable
          contextMenuItems={
            props.onCopyThought || props.onCiteText || props.onReadFromSelection
              ? [
                  ...(props.onCopyThought
                    ? [{ text: gt`Copy thought`, icon: "doc.on.doc", onPress: props.onCopyThought }]
                    : []),
                  ...(props.onCiteText
                    ? [
                        {
                          text: gt({ context: "verb, quote selected text" })`Cite`,
                          icon: "quote.bubble",
                          onPress: ({ text }: { text: string }) => props.onCiteText?.(text),
                        },
                      ]
                    : []),
                  ...(props.onReadFromSelection
                    ? [
                        {
                          text: gt`Read from here`,
                          icon: "speaker.wave.2",
                          onPress: ({
                            text,
                            selection,
                          }: {
                            text: string;
                            selection: { start: number };
                          }) => props.onReadFromSelection?.({ text, start: selection.start }),
                        },
                      ]
                    : []),
                ]
              : undefined
          }
          copyLinksAs={contextClipboardFragment ? "markdown" : undefined}
          onCopyPress={onCodeBlockCopy}
          onSelectionCopy={onSelectionCopy}
          selectionMenuConfig={selectionMenuConfig}
          selectionColor={props.textStyle.selectionColor}
          selectionHandleColor={props.textStyle.selectionHandleColor}
          md4cFlags={{
            latexMath: mathEnabled,
            hardSoftBreaks: props.preserveSoftBreaks ?? false,
            admonitions: true,
            preserveWindowsPaths: true,
          }}
          enableTaskListItemToggle={props.onTaskListItemPress !== undefined}
          onTaskListItemPress={props.onTaskListItemPress}
          enableCodeBlockWrapToggle
          spoilerOverlay="solid"
          onLinkPress={
            props.onLinkPress || props.onImagePress ? ({ url }) => onLinkPress(url) : undefined
          }
          onLinkLongPress={onLinkLongPress}
          linkContextMenuItems={linkContextMenuItems}
          linkPillContent={linkPillContent}
          accessibilityLabels={accessibilityLabels}
          onTextPress={props.onTextPress}
          highlights={props.highlights}
          onRenderedTextChange={props.onRenderedTextChange}
          onHighlightLayout={props.onHighlightLayout}
        />
      </View>
    );
    return props.textAlign ? (
      <MarkdownImageAlignContext value={props.textAlign}>{content}</MarkdownImageAlignContext>
    ) : (
      content
    );
  };

  return Platform.OS === "android" && props.fileContextMenu ? (
    <Menu
      shouldOpenOnLongPress
      title={activeMenu?.menu.title}
      actions={
        activeMenu?.menu.actions.map((action) => ({
          id: action.id,
          title: action.title,
          attributes: { disabled: action.disabled },
        })) ?? []
      }
      onPressAction={({ nativeEvent }) => {
        if (activeMenu) performMenuAction(activeMenu.url, nativeEvent.event);
      }}
      style={{ flexShrink: 1, minWidth: 0 }}
    >
      <MarkdownMenuAnchor renderMarkdown={renderMarkdown} />
    </Menu>
  ) : (
    renderMarkdown()
  );
}

function MarkdownMenuAnchor(props: {
  readonly renderMarkdown: (openMenu?: () => void) => ReactNode;
  readonly onLongPress?: () => void;
}) {
  return props.renderMarkdown(props.onLongPress);
}
