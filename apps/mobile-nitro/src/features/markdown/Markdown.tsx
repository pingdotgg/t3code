import { T3MarkdownView } from "app-t3markdown";
import { type ReactNode, useCallback, useContext } from "react";
import {
  registerView,
  RootLayoutContext,
  type SharedViewProps,
  View,
  viewPropsSetters,
} from "react-nitro-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useTheme } from "../../ui/theme.ts";
import { type MarkdownImage, markdownLinksJson, markdownParts } from "./markdownDocument.ts";
import { fileLinkColor, markdownStyleJson } from "./markdownStyle.ts";

interface NativeMarkdownProps extends SharedViewProps {
  markdown?: string;
  styleJson?: string;
  linksJson?: string;
  streaming?: boolean;
}

declare module "react-nitro-renderer" {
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
  markdown: (view, markdown) => {
    view.markdown = markdown ?? "";
  },
  streaming: (view, streaming) => {
    view.streaming = streaming ?? false;
  },
});

export type { MarkdownImage };

export interface MarkdownProps {
  readonly text: string;
  readonly streaming?: boolean;
  /** A link tapped or opened from its menu; without it, web links open in Safari. */
  readonly onLinkPress?: (url: string) => void;
  /** Draws images alone on a line, as apps/mobile's image renderer does; else the renderer does. */
  readonly renderImage?: (image: MarkdownImage) => ReactNode;
}

/** Markdown drawn by the enriched-markdown renderer, the one the React Native app uses. */
export function Markdown(props: MarkdownProps) {
  const parts = props.renderImage ? markdownParts(props.text) : null;
  if (parts === null || parts.length === 1) {
    const only = parts?.[0];
    return only?.kind === "image" ? (
      props.renderImage!(only.image)
    ) : (
      <MarkdownText text={props.text} streaming={props.streaming} onLinkPress={props.onLinkPress} />
    );
  }
  return (
    <View layout={{ gap: 8, alignItems: "stretch" }}>
      {parts.map((part, index) =>
        part.kind === "image" ? (
          <View key={part.line} layout={{ alignItems: "flex-start" }}>
            {props.renderImage!(part.image)}
          </View>
        ) : (
          <MarkdownText
            key={part.line}
            text={part.text}
            streaming={props.streaming === true && index === parts.length - 1}
            onLinkPress={props.onLinkPress}
          />
        ),
      )}
    </View>
  );
}

function MarkdownText(props: {
  readonly text: string;
  readonly streaming?: boolean | undefined;
  readonly onLinkPress?: ((url: string) => void) | undefined;
}) {
  const theme = useTheme();
  const requestLayout = useContext(RootLayoutContext);
  const m = useMessages();
  const styleJson = markdownStyleJson(theme, m);
  const linksJson = markdownLinksJson(props.text, fileLinkColor(theme));
  const { onLinkPress } = props;
  const bind = useCallback(
    (view: T3MarkdownView | null) => {
      if (view === null) return;
      // An image loading changes the height outside a commit, so the view asks for a layout pass.
      if (requestLayout !== undefined) view.setOnLayoutInvalidated(requestLayout);
      if (onLinkPress !== undefined) {
        view.setOnLinkPress(onLinkPress);
        // As apps/mobile: an image the renderer draws opens like a link to it.
        view.setOnImagePress(onLinkPress);
      }
      return () => {
        view.setOnLayoutInvalidated(undefined);
        view.setOnLinkPress(undefined);
        view.setOnImagePress(undefined);
      };
    },
    [requestLayout, onLinkPress],
  );
  return (
    <NativeMarkdown
      styleJson={styleJson}
      linksJson={linksJson}
      markdown={props.text}
      streaming={props.streaming ?? false}
      ref={bind}
    />
  );
}
