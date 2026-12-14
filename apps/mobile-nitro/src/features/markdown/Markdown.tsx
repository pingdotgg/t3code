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
import { type Theme, useTheme } from "../../ui/theme.ts";
import {
  joinLinksJson,
  type MarkdownImage,
  markdownLinksJson,
  markdownParts,
  nativeMarkdownDocument,
} from "./markdownDocument.ts";
import { fileLinkColor, markdownStyleJson, type MarkdownStyleVariant } from "./markdownStyle.ts";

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
  options?: {
    readonly splitImages?: boolean;
    readonly width?: number;
    readonly windowsDrivePaths?: boolean;
  },
): void {
  if (text.trim().length === 0) return;
  prewarmHost ??= new T3MarkdownView();
  const typography = appAtomRegistry.get(appearanceTypographyAtom);
  const windowsDrivePaths = options?.windowsDrivePaths;
  const styleJson = markdownStyleJson(theme, m, typography, undefined, windowsDrivePaths);
  const fileColor = fileLinkColor(theme);
  const width = options?.width ?? 0;
  if (options?.splitImages) {
    const parts = markdownParts(text, windowsDrivePaths);
    for (const part of parts) {
      if (part.kind !== "markdown") continue;
      const source = parts.length === 1 ? text : part.text;
      if (source.trim().length === 0) continue;
      const prepared = nativeMarkdownDocument(source, windowsDrivePaths);
      prewarmHost.prewarm(
        prepared.text,
        styleJson,
        joinLinksJson(
          prepared.embeddedLinksJson,
          markdownLinksJson(prepared.text, fileColor, windowsDrivePaths),
        ),
        width,
      );
    }
    return;
  }
  const prepared = nativeMarkdownDocument(text, windowsDrivePaths);
  prewarmHost.prewarm(
    prepared.text,
    styleJson,
    joinLinksJson(
      prepared.embeddedLinksJson,
      markdownLinksJson(prepared.text, fileColor, windowsDrivePaths),
    ),
    width,
  );
}

export type { MarkdownImage };

export interface MarkdownProps {
  readonly text: string;
  readonly streaming?: boolean;
  /** A canonical link destination, with media only for a generated video link. Defaults to the browser. */
  readonly onLinkPress?: (url: string, video?: MarkdownImage) => void;
  /**
   * Long-press menus of the links that have their own, as the native view's `linkMenusJson`. Any
   * other link gets Open, Copy and (on iOS) Share.
   */
  readonly linkMenusJson?: string;
  /** An item's id and canonical destination; generated videos also retain their media identity. */
  readonly onLinkMenuAction?: (url: string, id: string, video?: MarkdownImage) => void;
  /** More `linksJson` entries for this document (thread and mention chips), ahead of its file links. */
  readonly linksJson?: string;
  /** Where the text is drawn, when not on the thread's canvas. */
  readonly variant?: MarkdownStyleVariant;
  /** The host's `windowsDrivePaths` capability; `false` leaves inline `C:\x` as code. */
  readonly windowsDrivePaths?: boolean;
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
  const parts = props.renderImage ? markdownParts(props.text, props.windowsDrivePaths) : null;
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
        windowsDrivePaths={props.windowsDrivePaths}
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
            authoredImageHrefByUrl={part.imageHrefByUrl}
            streaming={props.streaming === true && index === parts.length - 1}
            onLinkPress={props.onLinkPress}
            linkMenusJson={props.linkMenusJson}
            onLinkMenuAction={props.onLinkMenuAction}
            linksJson={props.linksJson}
            variant={props.variant}
            windowsDrivePaths={props.windowsDrivePaths}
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

const MarkdownText = memo(function MarkdownText(props: {
  readonly text: string;
  readonly authoredImageHrefByUrl?: ReadonlyMap<string, string> | undefined;
  readonly streaming?: boolean | undefined;
  readonly onLinkPress?: ((url: string, video?: MarkdownImage) => void) | undefined;
  readonly linkMenusJson?: string | undefined;
  readonly onLinkMenuAction?:
    | ((url: string, id: string, video?: MarkdownImage) => void)
    | undefined;
  readonly linksJson?: string | undefined;
  readonly variant?: MarkdownStyleVariant | undefined;
  readonly windowsDrivePaths?: boolean | undefined;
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
  const styleJson = markdownStyleJson(theme, m, typography, props.variant, props.windowsDrivePaths);
  const {
    text: preparedText,
    canonicalImageHrefByUrl,
    embeddedLinksJson,
    videoByAlias,
    fileHrefByAlias,
  } = nativeMarkdownDocument(props.text, props.windowsDrivePaths);
  const linksJson = joinLinksJson(
    embeddedLinksJson,
    joinLinksJson(
      props.linksJson ?? "",
      markdownLinksJson(preparedText, fileLinkColor(theme), props.windowsDrivePaths),
    ),
  );
  const {
    onLinkPress,
    onLinkMenuAction,
    onImagePress,
    onTaskListItemPress,
    onBlockSlotsLayout,
    authoredImageHrefByUrl,
  } = props;
  const imagePress = onImagePress ?? onLinkPress;
  const bind = useCallback(
    (view: T3MarkdownView | null) => {
      if (view === null) return;
      // An image loading changes the height outside a commit, so the view asks for a layout pass.
      if (requestLayout !== undefined) view.setOnLayoutInvalidated(requestLayout);
      if (onLinkPress !== undefined) {
        view.setOnLinkPress((alias) => {
          const video = videoByAlias.get(alias);
          onLinkPress(video?.url ?? fileHrefByAlias.get(alias) ?? alias, video);
        });
      }
      if (onLinkMenuAction !== undefined) {
        view.setOnLinkMenuAction((alias, id) => {
          const video = videoByAlias.get(alias);
          onLinkMenuAction(video?.url ?? fileHrefByAlias.get(alias) ?? alias, id, video);
        });
      }
      if (imagePress !== undefined) {
        view.setOnImagePress((url) => {
          imagePress(authoredImageHrefByUrl?.get(url) ?? canonicalImageHrefByUrl.get(url) ?? url);
        });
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
      canonicalImageHrefByUrl,
      authoredImageHrefByUrl,
      videoByAlias,
      fileHrefByAlias,
      onTaskListItemPress,
      onBlockSlotsLayout,
    ],
  );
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
});
