import { useUiTranslation } from "../lib/useUiTranslation";
import { decodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import {
  resolveNativeMarkdownSegments,
  splitNativeMarkdownImages,
  type ResolvedNativeMarkdownSegment,
} from "../lib/markdownDocument";
import { nativeMarkdown } from "../lib/nativeMarkdownStream";
import { useGT } from "gt-react-native";
import {
  isValidElement,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  Platform,
  Share,
  StyleSheet,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
} from "react-native";
import {
  EnrichedMarkdownText,
  type AccessibilityLabels,
  type HighlightLayoutEvent,
  type MarkdownCodeBlock,
  type MarkdownImageBlock,
  type MarkdownImageOccurrence,
  type MarkdownImageSource,
  type MarkdownLinkOccurrence,
  type MarkdownRenderers,
  type MarkdownStyle,
  type RenderedTextBlock,
  type RenderedTextChangeEvent,
  type SelectionCopyEvent,
  type TaskListItemPressEvent,
  type TextContextMenuItem,
  type TextHighlight,
  type TextSelectionMenuConfig,
} from "react-native-enriched-markdown";
import { codeFenceRenderer } from "./codeBlockMarkdown";
import { HighlightedCodeBlock } from "./HighlightedCodeBlock";
import { MermaidCodeBlock } from "./MermaidCodeBlock";
import type {
  MarkdownFileContextMenu,
  SelectableMarkdownTextProps,
} from "./SelectableMarkdownText.types";

import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { Menu } from "../components/ui/Menu";
import { Button } from "../components/ui/Button";
import { useEnrichedLinkVariants } from "./useEnrichedLinkVariants";
import { useRetryingImageSource } from "./useRetryingImageSource";
import * as Dialog from "../components/ui/Dialog";
import {
  attachComposerContextClipboard,
  writeComposerContextClipboard,
  writePlainClipboardText,
} from "../lib/composerContextClipboard";
import { notifyClipboardWriteStart } from "../lib/clipboardWriteObserver";
import { writeCopiedSelectionComposerContext } from "./selectionCopyComposerContext";
import { copyTextWithHaptic } from "../lib/copyTextWithHaptic";
import type { HighlightScheme } from "../lib/highlights";
import {
  enrichedTextLinkRegex,
  enrichedModelDetails,
  enrichedModelReference,
  enrichedLinkVariantPattern,
  parseLeadingSlashSkillHref,
  restoreLeadingSlashSkillLinks,
  rewriteLeadingSlashSkillForMarkdown,
} from "../lib/enrichedLinkPresentation";
import { inlineCodeFileLinkRegexFor } from "@t3tools/shared/markdownLinks";

function enrichedStyle(
  style: SelectableMarkdownTextProps["textStyle"],
  dark: boolean,
  fontScale: number,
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
  const heading = (level: number) => {
    const fontSize = style.headingFontSizes?.[level - 1] ?? style.fontSize * (1.6 - level * 0.1);
    return {
      ...body,
      color: style.strongColor,
      fontFamily: style.headingFontFamily,
      fontWeight: boldFontWeight,
      fontSize,
      lineHeight: fontSize * 1.35,
      marginTop: 8,
    };
  };
  return {
    paragraph: body,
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
  onCiteFormula: SelectableMarkdownTextProps["onCiteFormula"],
  citeFormulaLabel: string,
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
      <View style={{ minWidth: 0 }}>
        <EnrichedMarkdownText
          // A blank line would end the paragraph, and so the math, early.
          markdown={`$$\n${block.code.replace(/\n\s*\n/g, "\n").trim()}\n$$`}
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
        {onCiteFormula ? (
          <View style={{ alignSelf: "flex-end" }}>
            <Button
              label={citeFormulaLabel}
              tone="text"
              size="compact"
              onPress={() => onCiteFormula(block.code.trim())}
            />
          </View>
        ) : null}
      </View>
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

interface EnrichedMarkdownSegmentShared {
  readonly props: SelectableMarkdownTextProps;
  readonly fileHrefs: ReadonlySet<string>;
  readonly textLinkRegex: RegExp | null;
  readonly baseMarkdownStyle: MarkdownStyle;
  readonly renderers: MarkdownRenderers;
  readonly resolveImageSource:
    | ((image: MarkdownImageOccurrence) => Promise<MarkdownImageSource | undefined>)
    | undefined;
  readonly accessibilityLabels: AccessibilityLabels;
  readonly selectionMenuConfig: TextSelectionMenuConfig;
  readonly copyLinksAs: "markdown" | undefined;
  readonly contextMenuItems: TextContextMenuItem[] | undefined;
  readonly onSelectionCopy: ((event: SelectionCopyEvent) => void) | undefined;
  readonly onLinkPress: (url: string) => void;
  readonly onLinkLongPress: ((event: { readonly url: string }) => void) | undefined;
  readonly onImagePress: ((url: string) => void) | undefined;
  readonly modelContextMenu: (url: string) => MarkdownFileContextMenu | undefined;
  readonly performMenuAction: (url: string, actionId: string) => void;
  readonly mathRenderingEnabled: boolean;
}

interface AndroidHighlightRange {
  readonly start: number;
  readonly end: number;
}

interface AndroidHeightFloorState {
  readonly layoutWidth: number | null;
  readonly measuredHeight: number | null;
  readonly measuredMarkdown: string | null;
  readonly renderedBottom: number | null;
  readonly renderedBottomMarkdown: string | null;
  readonly tailRange: AndroidHighlightRange | null;
  readonly tailRangeMarkdown: string | null;
  readonly minHeight: number | undefined;
}

export const INITIAL_ANDROID_HEIGHT_FLOOR: AndroidHeightFloorState = {
  layoutWidth: null,
  measuredHeight: null,
  measuredMarkdown: null,
  renderedBottom: null,
  renderedBottomMarkdown: null,
  tailRange: null,
  tailRangeMarkdown: null,
  minHeight: undefined,
};

type AndroidHeightFloorEvent =
  | {
      readonly kind: "layout";
      readonly width: number;
      readonly height: number;
      readonly markdown: string;
    }
  | {
      readonly kind: "renderedText";
      readonly text: string;
      readonly blocks: ReadonlyArray<RenderedTextBlock>;
      readonly markdown: string;
    }
  | {
      readonly kind: "highlightLayout";
      readonly renderedBottom: number | null;
      readonly markdown: string;
    };

const SEGMENT_CONTAINER_STYLE = { flexShrink: 1, minWidth: 0 } as const;

export function resolveAndroidTailHighlightRange(
  text: string,
  blocks: ReadonlyArray<RenderedTextBlock>,
): AndroidHighlightRange | null {
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!;
    if (block.end <= block.start) continue;
    if (block.kind !== "text") {
      return { start: block.start, end: block.end };
    }
    let end = Math.min(block.end, text.length);
    while (end > block.start) {
      while (end > block.start && (text[end - 1] === "\n" || text[end - 1] === "\r")) {
        end -= 1;
      }
      if (end <= block.start) break;
      const prevBreak = text.lastIndexOf("\n", end - 1);
      const start = prevBreak >= block.start ? prevBreak + 1 : block.start;
      if (text.slice(start, end).trim().length > 0) {
        return { start, end };
      }
      end = start;
    }
  }
  return null;
}

function resolveAndroidMinHeight(
  previous: number | undefined,
  measuredHeight: number | null,
  renderedBottom: number,
): number | undefined {
  if (previous !== undefined) return renderedBottom;
  return measuredHeight !== null && renderedBottom > measuredHeight + 1
    ? renderedBottom
    : undefined;
}

function rangesEqual(
  left: AndroidHighlightRange | null,
  right: AndroidHighlightRange | null,
): boolean {
  if (left === null || right === null) return left === right;
  return left.start === right.start && left.end === right.end;
}

export function reduceAndroidHeightFloor(
  state: AndroidHeightFloorState,
  event: AndroidHeightFloorEvent,
): AndroidHeightFloorState {
  if (event.kind === "layout") {
    const widthChanged = state.layoutWidth !== null && state.layoutWidth !== event.width;
    const renderedStale = widthChanged || state.renderedBottomMarkdown !== event.markdown;
    const renderedBottom = renderedStale ? null : state.renderedBottom;
    const renderedBottomMarkdown = renderedStale ? null : state.renderedBottomMarkdown;
    const minHeight =
      renderedBottom !== null
        ? resolveAndroidMinHeight(state.minHeight, event.height, renderedBottom)
        : state.minHeight;
    return {
      ...state,
      layoutWidth: event.width,
      measuredHeight: event.height,
      measuredMarkdown: event.markdown,
      renderedBottom,
      renderedBottomMarkdown,
      minHeight,
    };
  }
  if (event.kind === "renderedText") {
    const nextRange = resolveAndroidTailHighlightRange(event.text, event.blocks);
    if (nextRange === null) {
      return {
        ...state,
        tailRange: null,
        tailRangeMarkdown: event.markdown,
        renderedBottom: null,
        renderedBottomMarkdown: null,
        minHeight: undefined,
      };
    }
    const sameRange = rangesEqual(state.tailRange, nextRange);
    if (sameRange && state.tailRangeMarkdown === event.markdown) return state;
    return {
      ...state,
      tailRange: sameRange ? state.tailRange : nextRange,
      tailRangeMarkdown: event.markdown,
      renderedBottom: null,
      renderedBottomMarkdown: null,
    };
  }
  if (state.tailRangeMarkdown !== event.markdown) return state;
  if (event.renderedBottom === null) {
    return {
      ...state,
      renderedBottom: null,
      renderedBottomMarkdown: null,
      minHeight: undefined,
    };
  }
  const measuredHeight = state.measuredMarkdown === event.markdown ? state.measuredHeight : null;
  return {
    ...state,
    renderedBottom: event.renderedBottom,
    renderedBottomMarkdown: event.markdown,
    minHeight: resolveAndroidMinHeight(state.minHeight, measuredHeight, event.renderedBottom),
  };
}

/** One native document chunk. Each owns its link state, so splitting a reply keeps link pills per chunk. */
function EnrichedMarkdownSegment(props: {
  readonly markdown: string;
  readonly taskIndexOffset: number;
  readonly shared: EnrichedMarkdownSegmentShared;
}) {
  const { markdown, taskIndexOffset, shared } = props;
  const t = useUiTranslation();
  const isAndroid = Platform.OS === "android";
  const probeAndroidOverflow = isAndroid && shared.props.streaming !== true;
  const [parsedLinkUrls, setParsedLinkUrls] = useState<ReadonlyArray<string>>([]);
  // On Android, Yoga sizes EnrichedMarkdown with StaticLayout while its text draws in
  // AppCompatTextView; on OEM fonts (e.g. HyperOS) the text can run taller and overlap siblings.
  const androidFloorRef = useRef<AndroidHeightFloorState>(INITIAL_ANDROID_HEIGHT_FLOOR);
  const [androidTailRange, setAndroidTailRange] = useState<AndroidHighlightRange | null>(null);
  const [androidMinHeight, setAndroidMinHeight] = useState<number | undefined>(undefined);

  const applyAndroidFloorEvent = (event: AndroidHeightFloorEvent) => {
    const previous = androidFloorRef.current;
    const next = reduceAndroidHeightFloor(previous, event);
    androidFloorRef.current = next;
    if (next.tailRange !== previous.tailRange) setAndroidTailRange(next.tailRange);
    if (next.minHeight !== previous.minHeight) setAndroidMinHeight(next.minHeight);
  };

  // Keep layout tracking active while streaming so the final Yoga size is ready when probing turns on.
  const onAndroidLayout = isAndroid
    ? (event: LayoutChangeEvent) => {
        const { width, height } = event.nativeEvent.layout;
        applyAndroidFloorEvent({ kind: "layout", width, height, markdown });
      }
    : undefined;

  const onAndroidRenderedTextChange = probeAndroidOverflow
    ? (event: RenderedTextChangeEvent) => {
        applyAndroidFloorEvent({
          kind: "renderedText",
          text: event.text,
          blocks: event.blocks,
          markdown,
        });
      }
    : undefined;

  const androidHighlights = useMemo<ReadonlyArray<TextHighlight> | undefined>(
    () =>
      probeAndroidOverflow && androidTailRange !== null
        ? [
            {
              start: androidTailRange.start,
              end: androidTailRange.end,
              color: "transparent",
              borderRadius: 0,
              padding: 0,
            },
          ]
        : undefined,
    [probeAndroidOverflow, androidTailRange],
  );

  const onAndroidHighlightLayout = probeAndroidOverflow
    ? (event: HighlightLayoutEvent) => {
        const rect = event.highlights[0];
        applyAndroidFloorEvent({
          kind: "highlightLayout",
          renderedBottom: rect ? Math.ceil(rect.y + rect.height) : null,
          markdown,
        });
      }
    : undefined;

  const onLinksChange = (links: MarkdownLinkOccurrence[]) => {
    const urls = [...new Set(links.map((link) => link.url))];
    setParsedLinkUrls((previous) =>
      previous.length === urls.length && previous.every((url, index) => url === urls[index])
        ? previous
        : urls,
    );
  };
  // Recognized text links are added as the text is drawn, so onLinksChange never reports them.
  const textLinkKey = useMemo(
    () =>
      shared.textLinkRegex
        ? [...new Set(markdown.match(new RegExp(shared.textLinkRegex.source, "gu")) ?? [])].join(
            "\n",
          )
        : "",
    [markdown, shared.textLinkRegex],
  );
  const linkUrls = textLinkKey
    ? [...new Set([...parsedLinkUrls, ...textLinkKey.split("\n")])]
    : parsedLinkUrls;
  const { linkVariants, linkPillContent } = useEnrichedLinkVariants(
    linkUrls,
    shared.props,
    shared.fileHrefs,
  );
  const markdownStyle = useMemo(
    () => ({ ...shared.baseMarkdownStyle, linkVariants }),
    [shared.baseMarkdownStyle, linkVariants],
  );
  const linkRecognition = useMemo(
    () => ({ text: shared.textLinkRegex ?? undefined }),
    [shared.textLinkRegex],
  );
  const linkContextMenuItems =
    Platform.OS === "ios" &&
    (shared.props.fileContextMenu || shared.props.onLinkPress || shared.props.onImagePress)
      ? Object.fromEntries(
          linkUrls.map((url) => {
            const menu = shared.modelContextMenu(url) ??
              shared.props.fileContextMenu?.(url) ?? {
                title: parseLeadingSlashSkillHref(url) ?? url,
                actions: [
                  { id: "enriched-open-link", title: t("Open link") },
                  { id: "enriched-copy-link", title: t("Copy link") },
                  { id: "enriched-share-link", title: t("Share link") },
                ],
              };
            return [
              enrichedLinkVariantPattern(url),
              menu.actions.map((action) => ({
                text: action.title,
                disabled: "disabled" in action && action.disabled,
                onPress: () => shared.performMenuAction(url, action.id),
              })),
            ];
          }),
        )
      : undefined;
  // Native counts checkboxes per rendered document, so restore the reply-wide index.
  const onTaskListItemPress = shared.props.onTaskListItemPress
    ? (event: TaskListItemPressEvent) =>
        shared.props.onTaskListItemPress?.({
          index: event.index + taskIndexOffset,
          checked: event.checked,
          text: event.text,
        })
    : undefined;
  const containerStyle = useMemo(
    () =>
      probeAndroidOverflow && androidMinHeight !== undefined
        ? { flexShrink: 1, minWidth: 0, minHeight: androidMinHeight }
        : SEGMENT_CONTAINER_STYLE,
    [probeAndroidOverflow, androidMinHeight],
  );
  return (
    <EnrichedMarkdownText
      markdown={markdown}
      markdownStyle={markdownStyle}
      writingDirection={shared.props.writingDirection}
      onLinksChange={onLinksChange}
      renderers={shared.renderers}
      resolveImageSource={shared.resolveImageSource}
      onImagePress={shared.onImagePress ? ({ url }) => shared.onImagePress?.(url) : undefined}
      linkRecognition={linkRecognition}
      containerStyle={containerStyle}
      flavor="github"
      selectable
      contextMenuItems={shared.contextMenuItems}
      copyLinksAs={shared.copyLinksAs}
      onCopyPress={notifyClipboardWriteStart}
      onSelectionCopy={shared.onSelectionCopy}
      selectionMenuConfig={shared.selectionMenuConfig}
      selectionColor={shared.props.textStyle.selectionColor}
      selectionHandleColor={shared.props.textStyle.selectionHandleColor}
      md4cFlags={{
        latexMath: shared.mathRenderingEnabled,
        hardSoftBreaks: shared.props.preserveSoftBreaks ?? false,
        admonitions: true,
        preserveWindowsPaths: true,
      }}
      enableTaskListItemToggle={shared.props.onTaskListItemPress !== undefined}
      onTaskListItemPress={onTaskListItemPress}
      enableCodeBlockWrapToggle
      spoilerOverlay="solid"
      onLinkPress={
        shared.props.onLinkPress || shared.props.onImagePress
          ? ({ url }) => shared.onLinkPress(url)
          : undefined
      }
      onLinkLongPress={shared.onLinkLongPress}
      linkContextMenuItems={linkContextMenuItems}
      linkPillContent={linkPillContent}
      accessibilityLabels={shared.accessibilityLabels}
      onLayout={onAndroidLayout}
      highlights={androidHighlights}
      onRenderedTextChange={onAndroidRenderedTextChange}
      onHighlightLayout={onAndroidHighlightLayout}
    />
  );
}

/** Stable keys by occurrence, so streaming appends never remount earlier images or chunks. */
function keyedSegments<T>(
  segments: ReadonlyArray<ResolvedNativeMarkdownSegment<T>>,
): ReadonlyArray<{ readonly key: string; readonly segment: ResolvedNativeMarkdownSegment<T> }> {
  const imageOccurrences = new Map<string, number>();
  let markdownIndex = 0;
  return segments.map((segment) => {
    if (segment.kind === "markdown") {
      const key = `markdown:${markdownIndex}`;
      markdownIndex += 1;
      return { key, segment };
    }
    const occurrence = imageOccurrences.get(segment.href) ?? 0;
    imageOccurrences.set(segment.href, occurrence + 1);
    return { key: `image:${segment.href}:${occurrence}`, segment };
  });
}

/**
 * Standalone images render as React views in the same column instead of native slots. On Android the
 * library positions those slots with StaticLayout while its text uses AppCompatTextView, and the two
 * disagree in height on some devices, sliding every image out of place.
 */
function EnrichedMarkdownSegments(props: {
  readonly segments: ReadonlyArray<ResolvedNativeMarkdownSegment<ReactElement>>;
  readonly fallbackMarkdown: string;
  readonly shared: EnrichedMarkdownSegmentShared;
}) {
  const only = props.segments.length === 1 ? props.segments[0] : undefined;
  if (props.segments.length === 0 || only?.kind === "markdown") {
    return (
      <EnrichedMarkdownSegment
        markdown={only?.kind === "markdown" ? only.markdown : props.fallbackMarkdown}
        taskIndexOffset={only?.kind === "markdown" ? only.taskIndexOffset : 0}
        shared={props.shared}
      />
    );
  }
  return (
    <>
      {keyedSegments(props.segments).map(({ key, segment }, index) => {
        if (segment.kind === "markdown") {
          return (
            <EnrichedMarkdownSegment
              key={key}
              markdown={segment.markdown}
              taskIndexOffset={segment.taskIndexOffset}
              shared={props.shared}
            />
          );
        }
        const previous = props.segments[index - 1];
        const next = props.segments[index + 1];
        // Matches Enriched's own rhythm: paragraph marginBottom 8, image marginBottom 16, no trailing margin.
        return (
          <View
            key={key}
            style={{
              marginTop: previous?.kind === "markdown" ? 8 : 0,
              marginBottom: next === undefined ? 0 : 16,
            }}
          >
            {segment.image}
          </View>
        );
      })}
    </>
  );
}

export function MobileEnrichedMarkdownText(props: SelectableMarkdownTextProps) {
  const t = useUiTranslation();

  const { renderImage, resolveImageSource, fileEmbedLabel, windowsDrivePaths } = props;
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
      copy: { label: t("Copy") },
      copyAsMarkdown: { label: t("Copy as Markdown") },
      copyImageUrl: {
        label: t("Copy image URL"),
        pluralLabels: { other: gt`Copy ${{ count: "{count}" }} Image URLs` },
      },
    }),
    [gt, t],
  );
  const markdownSource = useMemo(
    () =>
      props.userMessage === true
        ? rewriteLeadingSlashSkillForMarkdown(props.markdown, props.skills)
        : props.markdown,
    [props.markdown, props.skills, props.userMessage],
  );
  const { markdown, fileHrefs } = useMemo(
    () =>
      nativeMarkdown(markdownSource, {
        fileLink: inlineCodeFileLinkRegexFor(windowsDrivePaths),
        math: mathEnabled,
        fileEmbedLabel,
      }),
    [markdownSource, fileEmbedLabel, mathEnabled, windowsDrivePaths],
  );
  const textLinkRegex = useMemo(
    () => enrichedTextLinkRegex(props.skills, props.models),
    [props.skills, props.models],
  );
  const [activeMenu, setActiveMenu] = useState<{
    url: string;
    menu: NonNullable<ReturnType<NonNullable<typeof props.fileContextMenu>>>;
  } | null>(null);
  const { onFileContextMenuAction } = props;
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
    const clipboardUrl = parseLeadingSlashSkillHref(url) ?? url;
    if (actionId === "enriched-open-link") onLinkPress(url);
    else if (actionId === "enriched-copy-link") copyTextWithHaptic(clipboardUrl);
    else if (actionId === "enriched-share-link") void Share.share({ message: clipboardUrl });
    else onFileContextMenuAction?.(url, actionId);
  };
  const contextClipboardFragment = useMemo(
    () => decodeComposerContextFragment(props.contextClipboardFragment),
    [props.contextClipboardFragment],
  );
  const rewriteCopiedClipboard = (text: string) => {
    if (contextClipboardFragment) {
      void writeComposerContextClipboard(text, contextClipboardFragment).catch(() => {});
    } else {
      void writePlainClipboardText(text).catch(() => {});
    }
  };
  const onSelectionCopy = (event: SelectionCopyEvent) => {
    notifyClipboardWriteStart();
    if (contextClipboardFragment) {
      writeCopiedSelectionComposerContext(
        event,
        contextClipboardFragment,
        attachComposerContextClipboard,
        rewriteCopiedClipboard,
      );
      return;
    }
    if (event.format === "imageUrls") return;
    const restored = restoreLeadingSlashSkillLinks(event.text);
    if (restored !== event.text) rewriteCopiedClipboard(restored);
  };
  const { fontScale } = useWindowDimensions();
  const baseMarkdownStyle = useMemo(() => {
    const style = enrichedStyle(props.textStyle, themeAppearance === "dark", fontScale);
    return {
      ...style,
      paragraph: props.textAlign
        ? { ...style.paragraph, textAlign: props.textAlign }
        : style.paragraph,
    };
  }, [props.textStyle, props.textAlign, themeAppearance, fontScale]);
  // The code renderer reads only the base style, so it stays the same function across link changes.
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
        props.onCiteFormula,
        gt`Cite formula`,
        selectionMenuConfig,
      ),
  };
  const resolveNativeImageSource = useRetryingImageSource(resolveImageSource);
  // Callers may pass a fresh renderer closure on every render; splitting only needs to know one exists.
  const hasImageRenderer = renderImage !== undefined;
  const splitSegments = useMemo(
    () => (hasImageRenderer ? splitNativeMarkdownImages(markdown) : null),
    [markdown, hasImageRenderer],
  );
  const segments = useMemo(
    () =>
      splitSegments
        ? resolveNativeMarkdownSegments(splitSegments, (image) => {
            const element = renderImage?.(image);
            return isValidElement(element) ? element : null;
          })
        : null,
    [splitSegments, renderImage],
  );
  const renderMarkdown = (openAndroidMenu?: () => void) => {
    const onLinkLongPress =
      Platform.OS === "android" && props.fileContextMenu
        ? ({ url }: { url: string }) => {
            const menu = modelContextMenu(url) ??
              props.fileContextMenu?.(url) ?? {
                title: parseLeadingSlashSkillHref(url) ?? url,
                actions: [
                  { id: "enriched-open-link", title: t("Open link") },
                  { id: "enriched-copy-link", title: t("Copy link") },
                ],
              };
            setActiveMenu({ url, menu });
            openAndroidMenu?.();
          }
        : undefined;
    const shared: EnrichedMarkdownSegmentShared = {
      props,
      fileHrefs,
      textLinkRegex,
      baseMarkdownStyle,
      renderers,
      resolveImageSource: resolveNativeImageSource,
      accessibilityLabels,
      selectionMenuConfig,
      copyLinksAs: contextClipboardFragment ? "markdown" : undefined,
      contextMenuItems:
        props.onCopyThought || props.onCiteText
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
            ]
          : undefined,
      onSelectionCopy,
      onLinkPress,
      onLinkLongPress,
      onImagePress:
        props.onImagePress || props.onLinkPress
          ? (url) => (props.onImagePress ?? props.onLinkPress)?.(url)
          : undefined,
      modelContextMenu,
      performMenuAction,
      mathRenderingEnabled: mathEnabled,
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
        {segments ? (
          <EnrichedMarkdownSegments
            segments={segments}
            fallbackMarkdown={markdown}
            shared={shared}
          />
        ) : (
          <EnrichedMarkdownSegment markdown={markdown} taskIndexOffset={0} shared={shared} />
        )}
      </View>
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
