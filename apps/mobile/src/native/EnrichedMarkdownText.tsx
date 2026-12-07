import { decodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import {
  markdownForNativeRendering,
  markdownWithFileEmbeds,
  markdownForNativeParsing,
  markdownWithInlineFileLinks,
  markdownWithTableBreaks,
  markdownWithTextDirection,
} from "../lib/markdownDocument";
import { useGT } from "gt-react-native";
import { isValidElement, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { Platform, Share, StyleSheet, useWindowDimensions } from "react-native";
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
import { codeFenceRenderer } from "./codeBlockMarkdown";
import { HighlightedCodeBlock } from "./HighlightedCodeBlock";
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

// Messages remount when a thread reopens or scrolls back into view, and these transforms parse the
// whole message each time (up to ~90 ms for a long thread). Each is a function of the text alone.
function cachedByText(transform: (markdown: string) => string) {
  const results = new Map<string, string>();
  return (markdown: string) => {
    let result = results.get(markdown);
    if (result === undefined) {
      result = transform(markdown);
      // Streaming messages pass through many texts; drop the oldest.
      if (results.size >= 100) results.delete(results.keys().next().value!);
      results.set(markdown, result);
    }
    return result;
  };
}
const renderedMarkdown = cachedByText((markdown) =>
  markdownWithTextDirection(markdownForNativeRendering(markdown, ENRICHED_INLINE_FILE_LINK_REGEX)),
);
const inlineLinkedMarkdown = cachedByText((markdown) =>
  markdownWithInlineFileLinks(markdownForNativeParsing(markdown), ENRICHED_INLINE_FILE_LINK_REGEX),
);
const tableBrokenMarkdown = cachedByText((markdown) =>
  markdownWithTextDirection(markdownWithTableBreaks(markdown)),
);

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

// The library caches its normalized style by object identity, and every message in a feed asks
// for the same style, so equal inputs share one object instead of a deep compare per mount.
const sharedStyles = new Map<string, MarkdownStyle>();
function sharedMarkdownStyle(
  style: SelectableMarkdownTextProps["textStyle"],
  textAlign: SelectableMarkdownTextProps["textAlign"],
  dark: boolean,
  fontScale: number,
): MarkdownStyle {
  const key = JSON.stringify([style, textAlign, dark, fontScale]);
  let shared = sharedStyles.get(key);
  if (!shared) {
    const base = enrichedStyle(style, dark, fontScale);
    shared = textAlign ? { ...base, paragraph: { ...base.paragraph, textAlign } } : base;
    if (sharedStyles.size >= 16) sharedStyles.delete(sharedStyles.keys().next().value!);
    sharedStyles.set(key, shared);
  }
  return shared;
}

/**
 * Each mount asks Intl.PluralRules for 0-100 images to label "Copy {count} Image URLs". The
 * polyfill's answers are cached (intl-polyfills), so asking once ahead keeps that off the first thread.
 */
export function prewarmMarkdownPlurals() {
  const rules = new Intl.PluralRules();
  for (let count = 0; count <= 100; count++) rules.select(count);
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
  const { markdown, fileHrefs } = useMemo(() => {
    if (!fileEmbedLabel) {
      return { markdown: renderedMarkdown(props.markdown), fileHrefs: new Set<string>() };
    }
    const files = markdownWithFileEmbeds(inlineLinkedMarkdown(props.markdown), fileEmbedLabel);
    return { ...files, markdown: tableBrokenMarkdown(files.markdown) };
  }, [props.markdown, fileEmbedLabel]);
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
    () =>
      sharedMarkdownStyle(props.textStyle, props.textAlign, themeAppearance === "dark", fontScale),
    [props.textStyle, props.textAlign, themeAppearance, fontScale],
  );
  // Link variants change as a message streams. The code renderer reads only the base style, so
  // it stays the same function and the library keeps its rendered blocks.
  const markdownStyle = useMemo(
    () =>
      Object.keys(linkVariants ?? {}).length === 0
        ? baseMarkdownStyle
        : { ...baseMarkdownStyle, linkVariants },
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

    return (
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
        containerStyle={{
          flexShrink: 1,
          minWidth: 0,
          marginTop: props.marginTop,
          marginBottom: props.marginBottom,
        }}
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
