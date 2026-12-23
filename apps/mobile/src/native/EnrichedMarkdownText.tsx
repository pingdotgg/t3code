import { decodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import { MOBILE_TABLE_LAYOUT, splitMarkdownTableBlocks } from "@t3tools/shared/mobileSurfaceStyle";
import {
  markdownForNativeRendering,
  markdownWithFileEmbeds,
  markdownForNativeParsing,
  markdownWithInlineFileLinks,
  markdownWithTableBreaks,
  markdownWithTextDirection,
} from "../lib/markdownDocument";
import { useGT } from "gt-react-native";
import {
  isValidElement,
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
  type MarkdownCodeBlock,
  type MarkdownImageBlock,
  type MarkdownLinkOccurrence,
  type MarkdownStyle,
  type SelectionCopyEvent,
  type TextSelectionMenuConfig,
} from "react-native-enriched-markdown";
import { isUserBubbleMarkdownStyle } from "./CodeBlockFrame";
import { codeFenceRenderer } from "./codeBlockMarkdown";
import { HighlightedCodeBlock } from "./HighlightedCodeBlock";
import { MarkdownTableView } from "./MarkdownTableView";
import { MermaidCodeBlock } from "./MermaidCodeBlock";
import type { SelectableMarkdownTextProps } from "./SelectableMarkdownText.types";

import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { Menu } from "../components/ui/Menu";
import { useEnrichedLinkVariants } from "./useEnrichedLinkVariants";
import { useRetryingImageSource } from "./useRetryingImageSource";
import * as Dialog from "../components/ui/Dialog";
import { attachComposerContextClipboard } from "../lib/composerContextClipboard";
import { notifyClipboardWriteStart } from "../lib/clipboardWriteObserver";
import { writeCopiedSelectionComposerContext } from "./selectionCopyComposerContext";
import { copyTextWithHaptic } from "../lib/copyTextWithHaptic";
import type { HighlightScheme } from "../lib/highlights";
import {
  ENRICHED_INLINE_FILE_LINK_REGEX,
  enrichedTextLinkRegex,
  enrichedModelDetails,
  enrichedModelReference,
  enrichedLinkVariantPattern,
} from "../lib/enrichedLinkPresentation";

function enrichedStyle(
  style: SelectableMarkdownTextProps["textStyle"],
  dark: boolean,
  fontScale: number,
  surfaceTokens: ReturnType<typeof useAppearancePreferences>["surfaceTokens"],
  themeVariables: ReturnType<typeof useAppearancePreferences>["themeVariables"],
  mediumFontFamily: string,
): MarkdownStyle {
  const { table } = surfaceTokens;
  const codeBlockSurface = isUserBubbleMarkdownStyle(style, themeVariables, surfaceTokens)
    ? surfaceTokens.bubbleWellSurface
    : surfaceTokens.codeBlockSurface;
  const monospace = style.monoFontFamily;
  // The system family bolds only by weight, and Android bolds fallback glyphs only at a bold weight (app.config.ts).
  const boldFontWeight = "bold";
  const block = {
    marginTop: 4,
    marginBottom: 12,
    borderRadius: 10,
    borderWidth: codeBlockSurface.borderColor === "transparent" ? 0 : StyleSheet.hairlineWidth,
    borderColor:
      codeBlockSurface.borderColor === "transparent"
        ? style.dividerColor
        : codeBlockSurface.borderColor,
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
    link: { color: style.linkColor, underline: false },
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
      backgroundColor: codeBlockSurface.backgroundColor,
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
      ...MOBILE_TABLE_LAYOUT,
      borderWidth: StyleSheet.hairlineWidth,
      fontSize: Math.max(12, Math.round(style.fontSize * 0.93)),
      lineHeight: Math.round(style.lineHeight * 0.93),
      borderColor: table.hairline,
      headerFontFamily: table.headerBold ? style.boldFontFamily : mediumFontFamily,
      headerTextColor: table.headerBold ? style.strongColor : style.color,
      headerBackgroundColor: table.headerFill,
      rowEvenBackgroundColor: table.fill,
      rowOddBackgroundColor: table.fill,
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
 * Diagram, math, and styled code fences drawn in React.
 * Diagrams and math stay native until complete; code blocks keep one styled frame throughout.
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

export function MobileEnrichedMarkdownText(props: SelectableMarkdownTextProps) {
  const { renderImage, resolveImageSource, fileEmbedLabel } = props;
  const gt = useGT();
  const { themeAppearance, mathRenderingEnabled, fontFamilies, surfaceTokens, themeVariables } =
    useAppearancePreferences();
  const mathEnabled = mathRenderingEnabled && !props.userMessage;
  const { table } = surfaceTokens;
  const mediumFontFamily = fontFamilies?.medium ?? props.textStyle.fontFamily;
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
  const { markdown, fileHrefs } = useMemo(() => {
    if (!fileEmbedLabel) {
      return {
        markdown: markdownWithTextDirection(
          markdownForNativeRendering(props.markdown, ENRICHED_INLINE_FILE_LINK_REGEX),
        ),
        fileHrefs: new Set<string>(),
      };
    }
    const content = markdownWithInlineFileLinks(
      markdownForNativeParsing(props.markdown),
      ENRICHED_INLINE_FILE_LINK_REGEX,
    );
    const files = markdownWithFileEmbeds(content, fileEmbedLabel);
    return {
      ...files,
      markdown: markdownWithTextDirection(markdownWithTableBreaks(files.markdown)),
    };
  }, [props.markdown, fileEmbedLabel]);
  const [parsedLinkUrls, setParsedLinkUrls] = useState<ReadonlyArray<string>>([]);
  const parsedLinksBySegmentRef = useRef(new Map<number, ReadonlyArray<string>>());
  const markdownSegments = useMemo(() => splitMarkdownTableBlocks(markdown), [markdown]);
  const onSegmentLinksChange = (segmentKey: number, links: MarkdownLinkOccurrence[]) => {
    const validKeys = new Set(markdownSegments.map((segment) => segment.line));
    for (const key of parsedLinksBySegmentRef.current.keys()) {
      if (!validKeys.has(key)) parsedLinksBySegmentRef.current.delete(key);
    }
    const segmentUrls = [...new Set(links.map((link) => link.url))];
    parsedLinksBySegmentRef.current.set(segmentKey, segmentUrls);
    const urls = [...new Set([...parsedLinksBySegmentRef.current.values()].flat())];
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
  const baseMarkdownStyle = useMemo(() => {
    const style = enrichedStyle(
      props.textStyle,
      themeAppearance === "dark",
      fontScale,
      surfaceTokens,
      themeVariables,
      mediumFontFamily,
    );
    return {
      ...style,
      paragraph: props.textAlign
        ? { ...style.paragraph, textAlign: props.textAlign }
        : style.paragraph,
    };
  }, [
    props.textStyle,
    props.textAlign,
    themeAppearance,
    fontScale,
    surfaceTokens,
    themeVariables,
    mediumFontFamily,
  ]);
  // Link variants change as a message streams. The code renderer reads only the base style, so
  // it stays the same function and the library keeps its rendered blocks.
  const markdownStyle = useMemo(
    () => ({ ...baseMarkdownStyle, linkVariants }),
    [baseMarkdownStyle, linkVariants],
  );
  // Fallback native table style when a top-level table cannot be parsed into MarkdownTableView.
  const framedTableMarkdownStyle = useMemo(
    () => ({
      ...markdownStyle,
      table: {
        ...markdownStyle.table,
        marginTop: 0,
        marginBottom: 0,
        borderRadius: 0,
        headerBackgroundColor: table.headerOverlay,
        rowEvenBackgroundColor: "transparent",
        rowOddBackgroundColor: "transparent",
      },
    }),
    [markdownStyle, table.headerOverlay],
  );
  const renderers = useMemo(
    () => ({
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
    }),
    [
      renderImage,
      props.textStyle,
      baseMarkdownStyle,
      mathEnabled,
      themeAppearance,
      accessibilityLabels,
      selectionMenuConfig,
    ],
  );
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

    const renderText = (
      segmentText: string,
      segmentKey: number,
      styleForSegment: MarkdownStyle,
    ) => (
      <EnrichedMarkdownText
        markdown={segmentText}
        markdownStyle={styleForSegment}
        writingDirection={props.writingDirection}
        onLinksChange={(links) => onSegmentLinksChange(segmentKey, links)}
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
          props.onCiteText || props.onReadFromSelection
            ? [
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
        onCopyPress={notifyClipboardWriteStart}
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
    );

    const hasFramedTable = markdownSegments.some((segment) => segment.kind === "table");

    return (
      <View
        style={{
          flexShrink: 1,
          minWidth: 0,
          marginTop: props.marginTop,
          marginBottom: props.marginBottom,
        }}
      >
        {!hasFramedTable
          ? renderText(markdown, 0, markdownStyle)
          : markdownSegments.map((segment) =>
              segment.kind === "table" ? (
                <MarkdownTableView
                  key={`table:${segment.line}`}
                  markdown={segment.text}
                  textStyle={props.textStyle}
                  onLinkPress={props.onLinkPress || props.onImagePress ? onLinkPress : undefined}
                  fallback={() => renderText(segment.text, segment.line, framedTableMarkdownStyle)}
                />
              ) : (
                <View key={`md:${segment.line}`} style={{ flexShrink: 1, minWidth: 0 }}>
                  {renderText(segment.text, segment.line, markdownStyle)}
                </View>
              ),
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
