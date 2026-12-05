import { T3MarkdownView } from "app-t3markdown";
import { Platform } from "nitro-ui-core";
import { memo, type ReactNode, useCallback, useContext } from "react";
import {
  registerView,
  RootLayoutContext,
  type SharedViewProps,
  View,
  viewPropsSetters,
} from "nitro-ui-renderer";

import { markdownWithLiteralSingleTildes } from "@t3tools/shared/markdownChatTildes";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { appearanceTypographyAtom, useAppearanceTypography } from "../../ui/fonts.ts";
import { type Theme, useTheme } from "../../ui/theme.ts";
import {
  type MarkdownImage,
  markdownLinksJson,
  markdownParts,
  markdownWithMultilineFileLinks,
} from "./markdownDocument.ts";
import { fileLinkColor, markdownStyleJson } from "./markdownStyle.ts";

interface NativeMarkdownProps extends SharedViewProps {
  markdown?: string;
  styleJson?: string;
  linksJson?: string;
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

const chatMarkdown = new Map<string, string>();

/**
 * The text the native view parses. On iOS it always strikes `~one~`, so chat escapes single
 * tildes, last: the passes before it read the authored text. Android's tokenizer strikes only
 * `~~two~~` and shows a backslash as written.
 */
function nativeMarkdown(text: string, chat: boolean | undefined): string {
  const prepared = markdownWithMultilineFileLinks(text);
  if (!chat || Platform.OS !== "ios" || !prepared.includes("~")) return prepared;
  let escaped = chatMarkdown.get(prepared);
  if (escaped === undefined) {
    if (chatMarkdown.size >= 256) chatMarkdown.delete(chatMarkdown.keys().next().value!);
    chatMarkdown.set(prepared, (escaped = markdownWithLiteralSingleTildes(prepared)));
  }
  return escaped;
}

let prewarmHost: T3MarkdownView | null = null;

/** Pre-parses and pre-lays out non-streaming markdown off the scroll critical path. */
export function prewarmMarkdown(
  text: string,
  theme: Theme,
  m: MessageResolver,
  options?: { readonly splitImages?: boolean; readonly width?: number; readonly chat?: boolean },
): void {
  if (text.trim().length === 0) return;
  prewarmHost ??= new T3MarkdownView();
  const typography = appAtomRegistry.get(appearanceTypographyAtom);
  const styleJson = markdownStyleJson(theme, m, typography);
  const fileColor = fileLinkColor(theme);
  const width = options?.width ?? 0;
  if (options?.splitImages) {
    const parts = markdownParts(text);
    for (const part of parts) {
      if (part.kind !== "markdown" || part.text.trim().length === 0) continue;
      const prepared = nativeMarkdown(part.text, options.chat);
      prewarmHost.prewarm(prepared, styleJson, markdownLinksJson(prepared, fileColor), width);
    }
    return;
  }
  const prepared = nativeMarkdown(text, options?.chat);
  prewarmHost.prewarm(prepared, styleJson, markdownLinksJson(prepared, fileColor), width);
}

export type { MarkdownImage };

export interface MarkdownProps {
  readonly text: string;
  /**
   * Chat text, where a single `~` is text (`1~3`, `~/a`) and only `~~two~~` strikes. Files and
   * forge bodies leave it off and keep GFM's `~one~`.
   */
  readonly chat?: boolean;
  readonly streaming?: boolean;
  /** A link tapped or opened from its menu; without it, web links open in Safari. */
  readonly onLinkPress?: (url: string) => void;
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
        chat={props.chat}
        streaming={props.streaming}
        onLinkPress={props.onLinkPress}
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
            chat={props.chat}
            streaming={props.streaming === true && index === parts.length - 1}
            onLinkPress={props.onLinkPress}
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
  readonly chat?: boolean | undefined;
  readonly streaming?: boolean | undefined;
  readonly onLinkPress?: ((url: string) => void) | undefined;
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
  const styleJson = markdownStyleJson(theme, m, typography);
  const preparedText = nativeMarkdown(props.text, props.chat);
  const linksJson = markdownLinksJson(preparedText, fileLinkColor(theme));
  const { onLinkPress, onImagePress, onTaskListItemPress, onBlockSlotsLayout } = props;
  const imagePress = onImagePress ?? onLinkPress;
  const bind = useCallback(
    (view: T3MarkdownView | null) => {
      if (view === null) return;
      // An image loading changes the height outside a commit, so the view asks for a layout pass.
      if (requestLayout !== undefined) view.setOnLayoutInvalidated(requestLayout);
      if (onLinkPress !== undefined) {
        view.setOnLinkPress(onLinkPress);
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
        view.setOnImagePress(undefined);
        view.setOnTaskListItemPress(undefined);
        view.setOnBlockSlotsLayout(undefined);
      };
    },
    [requestLayout, onLinkPress, imagePress, onTaskListItemPress, onBlockSlotsLayout],
  );
  return (
    <NativeMarkdown
      styleJson={styleJson}
      linksJson={linksJson}
      blockSlotsJson={props.blockSlotsJson ?? ""}
      markdown={preparedText}
      streaming={props.streaming ?? false}
      ref={bind}
    />
  );
});
