import {
  MOBILE_TABLE_LAYOUT,
  parseMarkdownTable,
  splitMarkdownSurfaceBlocks,
  type MarkdownTableAlignment,
} from "@t3tools/shared/mobileSurfaceStyle";
import { T3MarkdownView } from "app-t3markdown";
import { memo, type ReactNode, useCallback, useContext } from "react";
import {
  registerView,
  RootLayoutContext,
  type SharedViewProps,
  View,
  viewPropsSetters,
} from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { appearanceTypographyAtom, useAppearanceTypography } from "../../ui/fonts.ts";
import { SurfaceFrame } from "../../ui/SurfaceFrame.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import {
  joinLinksJson,
  type MarkdownImage,
  markdownLinksJson,
  markdownParts,
  markdownWithHtmlImages,
  markdownWithMultilineFileLinks,
} from "./markdownDocument.ts";
import { fileLinkColor, markdownStyleJson, type MarkdownStyleVariant } from "./markdownStyle.ts";
import { MarkdownTableView } from "./MarkdownTableView.tsx";

interface NativeMarkdownProps extends SharedViewProps {
  markdown?: string;
  styleJson?: string;
  linksJson?: string;
  linkMenusJson?: string;
  hugsContent?: boolean;
  preserveSoftBreaks?: boolean;
  literalMath?: boolean;
  blockSlotsJson?: string;
  streaming?: boolean;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    T3MarkdownView: { view: T3MarkdownView; props: NativeMarkdownProps };
  }
}

const NativeMarkdown = registerView("T3MarkdownView", () => new T3MarkdownView(), {
  ...viewPropsSetters,
  styleJson: (view, styleJson) => {
    view.styleJson = styleJson ?? "";
  },
  linksJson: (view, linksJson) => {
    view.linksJson = linksJson ?? "";
  },
  linkMenusJson: (view, linkMenusJson) => {
    view.linkMenusJson = linkMenusJson ?? "";
  },
  hugsContent: (view, hugsContent) => {
    view.hugsContent = hugsContent ?? false;
  },
  literalMath: (view, literalMath) => {
    view.literalMath = literalMath ?? false;
  },
  preserveSoftBreaks: (view, preserveSoftBreaks) => {
    view.preserveSoftBreaks = preserveSoftBreaks ?? false;
  },
  blockSlotsJson: (view, blockSlotsJson) => {
    view.blockSlotsJson = blockSlotsJson ?? "";
  },
  markdown: (view, markdown) => {
    view.markdown = markdown ?? "";
  },
  streaming: (view, streaming) => {
    view.streaming = streaming ?? false;
  },
});

let prewarmHost: T3MarkdownView | null = null;

/** Pre-parses and pre-lays out non-streaming markdown off the scroll critical path. */
export function prewarmMarkdown(
  text: string,
  theme: Theme,
  m: MessageResolver,
  options?: { readonly splitImages?: boolean; readonly width?: number },
): void {
  if (text.trim().length === 0) return;
  prewarmHost ??= new T3MarkdownView();
  const typography = appAtomRegistry.get(appearanceTypographyAtom);
  const styleJson = markdownStyleJson(theme, m, typography);
  const framedCodeStyleJson = markdownStyleJson(theme, m, typography, "framed-code");
  const framedTableStyleJson = markdownStyleJson(theme, m, typography, "framed-table");
  const fileColor = fileLinkColor(theme);
  const width = options?.width ?? 0;
  const prewarmChunk = (chunk: string) => {
    const prepared = markdownWithMultilineFileLinks(markdownWithHtmlImages(chunk));
    const segments = splitMarkdownSurfaceBlocks(prepared);
    if (!segments.some((segment) => segment.kind !== "markdown")) {
      prewarmHost!.prewarm(prepared, styleJson, markdownLinksJson(prepared, fileColor), width);
      return;
    }
    for (const segment of segments) {
      if (segment.kind === "table") {
        if (parseMarkdownTable(segment.text) === null) {
          prewarmHost!.prewarm(
            segment.text,
            framedTableStyleJson,
            markdownLinksJson(segment.text, fileColor),
            width,
          );
        }
        continue;
      }
      const segStyle = segment.kind === "code" ? framedCodeStyleJson : styleJson;
      const segLinks = segment.kind === "code" ? "" : markdownLinksJson(segment.text, fileColor);
      prewarmHost!.prewarm(segment.text, segStyle, segLinks, width);
    }
  };
  if (options?.splitImages) {
    const parts = markdownParts(text);
    for (const part of parts) {
      if (part.kind !== "markdown" || part.text.trim().length === 0) continue;
      prewarmChunk(part.text);
    }
    return;
  }
  prewarmChunk(text);
}

export type { MarkdownImage };

export interface MarkdownProps {
  readonly text: string;
  readonly streaming?: boolean;
  /** A link tapped, or opened from the default menu; without it, web links open in Safari. */
  readonly onLinkPress?: (url: string) => void;
  /**
   * Long-press menus of the links that have their own, as the native view's `linkMenusJson`. Any
   * other link gets Open, Copy and (on iOS) Share.
   */
  readonly linkMenusJson?: string;
  /** An item of a link's own menu chosen, by its id. */
  readonly onLinkMenuAction?: (url: string, id: string) => void;
  /** More `linksJson` entries for this document (thread and mention chips), ahead of its file links. */
  readonly linksJson?: string;
  /** Where the text is drawn, when not on the thread's canvas. */
  readonly variant?: MarkdownStyleVariant;
  /** An image drawn inside the native renderer tapped; falls back to `onLinkPress`. */
  readonly onImagePress?: (url: string) => void;
  /** Called when a GFM task-list checkbox is toggled. */
  readonly onTaskListItemPress?: (index: number, checked: boolean, text: string) => void;
  /** Active native block slots (`{ [slotId]: heightPt }`) and layout callback. */
  readonly blockSlotsJson?: string;
  readonly onBlockSlotsLayout?: (layoutJson: string) => void;
  /** Draws images alone on a line, as apps/mobile's image renderer does; else the renderer does. */
  readonly renderImage?: (image: MarkdownImage, index: number) => ReactNode;
}

const PARTS_LAYOUT = { gap: 8, alignItems: "stretch" } as const;
const IMAGE_PART_LAYOUT = { alignItems: "flex-start" } as const;

/** Markdown drawn by the enriched-markdown renderer, the one the React Native app uses. */
export const Markdown = memo(function Markdown(props: MarkdownProps) {
  const parts = props.renderImage ? markdownParts(props.text) : null;
  if (parts === null || parts.length === 1) {
    const only = parts?.[0];
    return only?.kind === "image" ? (
      props.renderImage!(only.image, 0)
    ) : (
      <MarkdownText
        text={props.text}
        streaming={props.streaming}
        onLinkPress={props.onLinkPress}
        linkMenusJson={props.linkMenusJson}
        onLinkMenuAction={props.onLinkMenuAction}
        linksJson={props.linksJson}
        variant={props.variant}
        onImagePress={props.onImagePress}
        onTaskListItemPress={props.onTaskListItemPress}
        blockSlotsJson={props.blockSlotsJson}
        onBlockSlotsLayout={props.onBlockSlotsLayout}
      />
    );
  }
  let imageIndex = 0;
  return (
    <View layout={PARTS_LAYOUT}>
      {parts.map((part, index) =>
        part.kind === "image" ? (
          <View key={`img:${part.line}:${part.slot ?? 0}`} layout={IMAGE_PART_LAYOUT}>
            {props.renderImage!(part.image, imageIndex++)}
          </View>
        ) : (
          <MarkdownText
            key={`md:${part.line}`}
            text={part.text}
            streaming={props.streaming === true && index === parts.length - 1}
            onLinkPress={props.onLinkPress}
            linkMenusJson={props.linkMenusJson}
            onLinkMenuAction={props.onLinkMenuAction}
            linksJson={props.linksJson}
            variant={props.variant}
            onImagePress={props.onImagePress}
            onTaskListItemPress={props.onTaskListItemPress}
            blockSlotsJson={props.blockSlotsJson}
            onBlockSlotsLayout={props.onBlockSlotsLayout}
          />
        ),
      )}
    </View>
  );
});

const TABLE_FRAME_LAYOUT = { marginTop: 4, marginBottom: 12 } as const;
const CODE_FRAME_LAYOUT = { marginTop: 4, marginBottom: 12 } as const;

const MarkdownText = memo(function MarkdownText(props: {
  readonly text: string;
  readonly streaming?: boolean | undefined;
  readonly onLinkPress?: ((url: string) => void) | undefined;
  readonly linkMenusJson?: string | undefined;
  readonly onLinkMenuAction?: ((url: string, id: string) => void) | undefined;
  readonly linksJson?: string | undefined;
  readonly variant?: MarkdownStyleVariant | undefined;
  readonly onImagePress?: ((url: string) => void) | undefined;
  readonly onTaskListItemPress?:
    | ((index: number, checked: boolean, text: string) => void)
    | undefined;
  readonly blockSlotsJson?: string | undefined;
  readonly onBlockSlotsLayout?: ((layoutJson: string) => void) | undefined;
}) {
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const requestLayout = useContext(RootLayoutContext);
  const m = useMessages();
  const styleJson = markdownStyleJson(theme, m, typography, "plain", props.variant);
  const linkColor = fileLinkColor(theme);
  const preparedText = markdownWithMultilineFileLinks(markdownWithHtmlImages(props.text));
  const linksJson = joinLinksJson(
    props.linksJson ?? "",
    markdownLinksJson(preparedText, linkColor),
  );
  const { onLinkPress, onLinkMenuAction, onImagePress, onTaskListItemPress, onBlockSlotsLayout } =
    props;
  const imagePress = onImagePress ?? onLinkPress;
  const bind = useCallback(
    (view: T3MarkdownView | null) => {
      if (view === null) return;
      // An image loading changes the height outside a commit, so the view asks for a layout pass.
      if (requestLayout !== undefined) view.setOnLayoutInvalidated(requestLayout);
      if (onLinkPress !== undefined) {
        view.setOnLinkPress(onLinkPress);
      }
      if (onLinkMenuAction !== undefined) {
        view.setOnLinkMenuAction(onLinkMenuAction);
      }
      if (imagePress !== undefined) {
        view.setOnImagePress(imagePress);
      }
      if (onTaskListItemPress !== undefined) {
        view.setOnTaskListItemPress(onTaskListItemPress);
      }
      if (onBlockSlotsLayout !== undefined) {
        view.setOnBlockSlotsLayout(onBlockSlotsLayout);
      }
      return () => {
        view.setOnLayoutInvalidated(undefined);
        view.setOnLinkPress(undefined);
        view.setOnLinkMenuAction(undefined);
        view.setOnImagePress(undefined);
        view.setOnTaskListItemPress(undefined);
        view.setOnBlockSlotsLayout(undefined);
      };
    },
    [
      requestLayout,
      onLinkPress,
      onLinkMenuAction,
      imagePress,
      onTaskListItemPress,
      onBlockSlotsLayout,
    ],
  );
  const renderCellMarkdown = useCallback(
    (cellMarkdown: string, isHeader: boolean, alignment: MarkdownTableAlignment) => (
      <NativeMarkdown
        styleJson={markdownStyleJson(theme, m, typography, {
          mode: "table-cell",
          isHeader,
          alignment,
        })}
        linksJson={markdownLinksJson(cellMarkdown, linkColor)}
        blockSlotsJson=""
        markdown={cellMarkdown}
        streaming={false}
        ref={bind}
      />
    ),
    [theme, m, typography, linkColor, bind],
  );
  const hasBlockSlots = (props.blockSlotsJson ?? "").length > 0;
  const segments =
    hasBlockSlots || props.variant === "userBubble"
      ? null
      : splitMarkdownSurfaceBlocks(preparedText);
  const hasFramedSurface =
    segments !== null && segments.some((segment) => segment.kind !== "markdown");
  if (!hasFramedSurface) {
    return (
      <NativeMarkdown
        styleJson={styleJson}
        linksJson={linksJson}
        linkMenusJson={props.linkMenusJson ?? ""}
        hugsContent={props.variant === "userBubble"}
        // apps/mobile's `preserveSoftBreaks`: a line break the user typed stays a line break.
        preserveSoftBreaks={props.variant === "userBubble"}
        literalMath={props.variant === "userBubble"}
        blockSlotsJson={props.blockSlotsJson ?? ""}
        markdown={preparedText}
        streaming={props.streaming ?? false}
        ref={bind}
      />
    );
  }
  const framedTableStyleJson = markdownStyleJson(theme, m, typography, "framed-table");
  const framedCodeStyleJson = markdownStyleJson(theme, m, typography, "framed-code");
  return (
    <View layout={PARTS_LAYOUT}>
      {segments.map((segment, index) => {
        const isLast = index === segments.length - 1;
        if (segment.kind === "table") {
          const parsed = parseMarkdownTable(segment.text);
          if (parsed !== null) {
            return (
              <MarkdownTableView
                key={`table:${segment.line}`}
                markdown={segment.text}
                parsed={parsed}
                renderCellMarkdown={renderCellMarkdown}
              />
            );
          }
          return (
            <SurfaceFrame
              key={`table:${segment.line}`}
              tokens={theme.surfaceTokens.tableSurface}
              cornerRadius={MOBILE_TABLE_LAYOUT.borderRadius}
              layout={TABLE_FRAME_LAYOUT}
            >
              <NativeMarkdown
                styleJson={framedTableStyleJson}
                linksJson={markdownLinksJson(segment.text, linkColor)}
                blockSlotsJson=""
                markdown={segment.text}
                streaming={props.streaming === true && isLast}
                ref={bind}
              />
            </SurfaceFrame>
          );
        }
        if (segment.kind === "code") {
          return (
            <SurfaceFrame
              key={`code:${segment.line}`}
              tokens={theme.surfaceTokens.codeBlockSurface}
              cornerRadius={10}
              layout={CODE_FRAME_LAYOUT}
            >
              <NativeMarkdown
                styleJson={framedCodeStyleJson}
                linksJson=""
                blockSlotsJson=""
                markdown={segment.text}
                streaming={props.streaming === true && isLast}
                ref={bind}
              />
            </SurfaceFrame>
          );
        }
        return (
          <View key={`md:${segment.line}`}>
            <NativeMarkdown
              styleJson={styleJson}
              linksJson={markdownLinksJson(segment.text, linkColor)}
              blockSlotsJson=""
              markdown={segment.text}
              streaming={props.streaming === true && isLast}
              ref={bind}
            />
          </View>
        );
      })}
    </View>
  );
});
