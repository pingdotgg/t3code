import { T3MarkdownView } from "app-t3markdown";
import { useContext, useMemo } from "react";
import {
  registerView,
  RootLayoutContext,
  type SharedViewProps,
  viewPropsSetters,
} from "react-nitro-renderer";

import { useTheme } from "../../ui/theme.ts";
import { markdownStyleJson } from "./markdownStyle.ts";

interface NativeMarkdownProps extends SharedViewProps {
  markdown?: string;
  styleJson?: string;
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
  markdown: (view, markdown) => {
    view.markdown = markdown ?? "";
  },
  streaming: (view, streaming) => {
    view.streaming = streaming ?? false;
  },
});

/** Markdown drawn by the enriched-markdown renderer, the one the React Native app uses. */
export function Markdown(props: { readonly text: string; readonly streaming?: boolean }) {
  const theme = useTheme();
  const requestLayout = useContext(RootLayoutContext);
  const styleJson = useMemo(() => markdownStyleJson(theme), [theme]);
  return (
    <NativeMarkdown
      styleJson={styleJson}
      markdown={props.text}
      streaming={props.streaming ?? false}
      // An image loading changes the height outside a commit, so the view asks for a layout pass.
      ref={(view) => {
        if (view === null || requestLayout === undefined) return;
        view.setOnLayoutInvalidated(requestLayout);
        return () => view.setOnLayoutInvalidated(undefined);
      }}
    />
  );
}
