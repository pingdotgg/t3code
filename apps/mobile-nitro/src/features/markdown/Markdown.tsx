import type { CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import { msg } from "gt-i18n";
import { T3MarkdownView } from "app-t3markdown";
import { memo, type ReactNode, useCallback, useLayoutEffect, useState } from "react";
import { Platform } from "nitro-ui-core";
import { registerView, type SharedViewProps, View, viewPropsSetters } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { appearanceTypographyAtom, useAppearanceTypography } from "../../ui/fonts.ts";
import { type Theme, useTheme } from "../../ui/theme.ts";
import {
  agentMarkdownParts,
  androidMathJson,
  foldedMarkdownParts,
  joinLinksJson,
  type MarkdownImage,
  type MarkdownPart,
  markdownLinksJson,
  markdownCitationRange,
  markdownParts,
  markdownWithoutFileLinks,
  markdownWithWholeMath,
  preparedMarkdown,
} from "./markdownDocument.ts";
import { MarkdownFold } from "./MarkdownFold.tsx";
import { fileLinkColor, markdownStyleJson, type MarkdownStyleVariant } from "./markdownStyle.ts";

interface NativeMarkdownProps extends SharedViewProps {
  markdown?: string;
  styleJson?: string;
  linksJson?: string;
  linkMenusJson?: string;
  hugsContent?: boolean;
  preserveSoftBreaks?: boolean;
  literalMath?: boolean;
  mathJson?: string;
  mathScrollKey?: string;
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
  mathScrollKey: (view, key) => {
    view.mathScrollKey = key ?? "";
  },
  mathJson: (view, mathJson) => {
    view.mathJson = mathJson ?? "";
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

// Only the iOS renderer parses with md4c; Android's links bare URLs itself.
function preparedForRenderer(
  source: string,
  theme: Theme,
  variant: MarkdownStyleVariant | undefined,
  windowsDrivePaths: boolean | undefined,
) {
  // A user bubble shows its math as written.
  const text =
    Platform.OS === "ios" && variant !== "userBubble" ? markdownWithWholeMath(source) : source;
  const preparedText =
    variant === "forge"
      ? markdownWithoutFileLinks(text, Platform.OS === "ios")
      : preparedMarkdown(text, Platform.OS === "ios", windowsDrivePaths);
  return {
    preparedText,
    fileLinks: variant === "forge" ? "" : markdownLinksJson(preparedText, fileLinkColor(theme)),
    mathJson:
      Platform.OS === "android" && variant !== "userBubble" ? androidMathJson(preparedText) : "",
  };
}

let prewarmHost: T3MarkdownView | null = null;

/** Pre-parses and pre-lays out non-streaming markdown off the scroll critical path. */
export function prewarmMarkdown(
  text: string,
  theme: Theme,
  m: MessageResolver,
  options?: {
    readonly variant?: MarkdownStyleVariant;
    readonly splitImages?: boolean;
    readonly width?: number;
    readonly windowsDrivePaths?: boolean;
  },
): void {
  if (text.trim().length === 0) return;
  const host = (prewarmHost ??= new T3MarkdownView());
  const typography = appAtomRegistry.get(appearanceTypographyAtom);
  const { variant, windowsDrivePaths, width = 0, splitImages } = options ?? {};
  const styleJson = markdownStyleJson(theme, m, typography, variant, windowsDrivePaths);
  const prewarm = (source: string) => {
    const { preparedText, fileLinks, mathJson } = preparedForRenderer(
      source,
      theme,
      variant,
      windowsDrivePaths,
    );
    host.prewarm(preparedText, styleJson, fileLinks, width, mathJson);
  };
  if (splitImages) {
    for (const part of agentMarkdownParts(text)) {
      if (part.kind !== "markdown" || part.text.trim().length === 0) continue;
      prewarm(part.text);
    }
    return;
  }
  prewarm(text);
}

export type { MarkdownImage };

export interface MarkdownProps {
  readonly text: string;
  readonly mathScrollKey?: string | undefined;
  /** Names the message, so a fold the user toggled stays so when its row is recycled. */
  readonly foldKey?: string | undefined;
  /** Folds an agent's `<details>` blocks where no images or templates are drawn. */
  readonly folds?: boolean;
  readonly streaming?: boolean;
  /** A link tapped, or opened from the default menu; without it, web links open in Safari. */
  readonly onLinkPress?: (url: string) => void;
  /**
   * Long-press menus of the links that have their own, as the native view's `linkMenusJson`. Any
   * other link gets Open, Copy and (on iOS) Share.
   */
  readonly linkMenusJson?: string;
  readonly onCite?: ((text: string, start: number, end: number) => void) | undefined;
  /** An item of a link's own menu chosen, by its id. */
  readonly onLinkMenuAction?: (url: string, id: string) => void;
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
  /**
   * Draws the templates Codex saved, with `renderImage`; without it a directive shows as written.
   * It marks an agent's text, whose `<details>` blocks render as folds.
   */
  readonly renderTemplate?: ((template: CodexArtifactTemplate) => ReactNode) | undefined;
}

const PARTS_LAYOUT = { gap: 8, alignItems: "stretch" } as const;
const IMAGE_PART_LAYOUT = { alignItems: "flex-start" } as const;
// apps/mobile's cards keep 8 pt of their own on each side; the gap between parts is one of them.
const TEMPLATE_MARGIN = 8;

/** Markdown drawn by the enriched-markdown renderer, the one the React Native app uses. */
/**
 * What the text parts of one split message share for Cite. One object for the
 * life of the message, read when the user cites, so a new delta or a new `onCite`
 * rebinds no native listener.
 */
interface CitationGroup {
  readonly views: Map<number, T3MarkdownView>;
  parts: ReturnType<typeof markdownParts>;
  cite: MarkdownProps["onCite"];
}

function citePart(group: CitationGroup, index: number, text: string, start: number, end: number) {
  const range = markdownCitationRange(
    group.parts,
    index,
    (i) => (i === index ? text : (group.views.get(i)?.citationText() ?? "")),
    start,
    end,
  );
  group.cite?.(range.text, range.start, range.end);
}

export const Markdown = memo(function Markdown(props: MarkdownProps) {
  const [group] = useState<CitationGroup>(() => ({ views: new Map(), parts: [], cite: undefined }));
  const parts = !props.renderImage
    ? props.folds
      ? foldedMarkdownParts(props.text)
      : null
    : props.renderTemplate
      ? agentMarkdownParts(props.text)
      : markdownParts(props.text);
  const cite = props.onCite;
  // A render that never commits must not change what the committed text views cite.
  /* oxlint-disable react/immutability -- `group` is one mutable record per mounted Markdown; only event callbacks read it, never render. */
  useLayoutEffect(() => {
    group.parts = parts ?? [];
    group.cite = cite;
  }, [group, parts, cite]);
  /* oxlint-enable react/immutability */
  const only = parts?.length === 1 ? parts[0] : undefined;
  if (parts === null || only?.kind === "markdown" || only?.kind === "image") {
    return only?.kind === "image" ? (
      props.renderImage!(only.image, 0)
    ) : (
      <MarkdownText
        text={props.text}
        mathScrollKey={props.mathScrollKey}
        streaming={props.streaming}
        onLinkPress={props.onLinkPress}
        linkMenusJson={props.linkMenusJson}
        onCite={props.onCite}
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
  const citationGroup = props.onCite ? group : undefined;
  let imageIndex = 0;
  return (
    <View layout={PARTS_LAYOUT}>
      {parts.map((part, index) =>
        part.kind === "image" ? (
          <View key={`img:${part.line}:${part.slot ?? 0}`} layout={IMAGE_PART_LAYOUT}>
            {/* oxlint-disable-next-line react/immutability -- map runs during render, so the count never changes after it */}
            {props.renderImage!(part.image, imageIndex++)}
          </View>
        ) : part.kind === "template" ? (
          <View
            key={`template:${part.line}`}
            layout={{
              marginTop: index === 0 || parts[index - 1]!.kind === "template" ? TEMPLATE_MARGIN : 0,
              marginBottom: index === parts.length - 1 ? TEMPLATE_MARGIN : 0,
            }}
          >
            {props.renderTemplate!(part.template)}
          </View>
        ) : part.kind === "details" ? (
          <FoldedMarkdown
            key={`details:${props.foldKey ?? part.summary}:${part.line}`}
            part={part}
            markdown={props}
            streaming={props.streaming === true && index === parts.length - 1}
            group={group}
            index={index}
          />
        ) : (
          <MarkdownText
            key={`md:${part.line}`}
            text={part.text}
            mathScrollKey={props.mathScrollKey}
            streaming={props.streaming === true && index === parts.length - 1}
            onLinkPress={props.onLinkPress}
            linkMenusJson={props.linkMenusJson}
            citationGroup={citationGroup}
            partIndex={index}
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

function FoldedMarkdown(props: {
  readonly part: Extract<MarkdownPart, { kind: "details" }>;
  readonly markdown: MarkdownProps;
  readonly streaming: boolean;
  readonly group: CitationGroup;
  readonly index: number;
}) {
  const { part, markdown, group, index } = props;
  const onCite = useCallback(
    (text: string, start: number, end: number) => citePart(group, index, text, start, end),
    [group, index],
  );
  const foldKey = markdown.foldKey && `${markdown.foldKey}:${part.line}`;
  return (
    <MarkdownFold stateKey={foldKey} summary={part.summary} initiallyOpen={part.open}>
      <Markdown
        {...markdown}
        text={part.text}
        streaming={props.streaming}
        foldKey={foldKey}
        mathScrollKey={markdown.mathScrollKey && `${markdown.mathScrollKey}:${part.line}`}
        onCite={markdown.onCite && onCite}
      />
    </MarkdownFold>
  );
}

const MarkdownText = memo(function MarkdownText(props: {
  readonly text: string;
  readonly mathScrollKey?: string | undefined;
  readonly streaming?: boolean | undefined;
  readonly onLinkPress?: ((url: string) => void) | undefined;
  readonly linkMenusJson?: string | undefined;
  /** Set on the text parts of a split message, which cite across their siblings. */
  readonly citationGroup?: CitationGroup | undefined;
  readonly partIndex?: number | undefined;
  readonly onCite?: MarkdownProps["onCite"];
  readonly onLinkMenuAction?: ((url: string, id: string) => void) | undefined;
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
  const m = useMessages();
  const styleJson = markdownStyleJson(theme, m, typography, props.variant, props.windowsDrivePaths);
  const { preparedText, fileLinks, mathJson } = preparedForRenderer(
    props.text,
    theme,
    props.variant,
    props.windowsDrivePaths,
  );
  const linksJson = joinLinksJson(props.linksJson ?? "", fileLinks);
  const {
    citationGroup,
    partIndex = 0,
    onCite,
    onLinkPress,
    onLinkMenuAction,
    onImagePress,
    onTaskListItemPress,
    onBlockSlotsLayout,
  } = props;
  const imagePress = onImagePress ?? onLinkPress;
  const bind = useCallback(
    (view: T3MarkdownView | null) => {
      if (view === null) return;
      citationGroup?.views.set(partIndex, view);
      const cite = citationGroup
        ? (text: string, start: number, end: number) =>
            citePart(citationGroup, partIndex, text, start, end)
        : onCite;
      if (cite) view.setOnCite(m(msg({ context: "verb, quote selected text" })`Cite`), cite);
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
        citationGroup?.views.delete(partIndex);
        if (cite) view.setOnCite("", undefined);
        view.setOnLinkPress(undefined);
        view.setOnLinkMenuAction(undefined);
        view.setOnImagePress(undefined);
        view.setOnTaskListItemPress(undefined);
        view.setOnBlockSlotsLayout(undefined);
      };
    },
    [
      citationGroup,
      partIndex,
      m,
      onCite,
      onLinkPress,
      onLinkMenuAction,
      imagePress,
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
      mathJson={mathJson}
      mathScrollKey={mathJson && props.mathScrollKey ? `${props.mathScrollKey}:${partIndex}` : ""}
      literalMath={props.variant === "userBubble"}
      blockSlotsJson={props.blockSlotsJson ?? ""}
      markdown={preparedText}
      streaming={props.streaming ?? false}
      ref={bind}
    />
  );
});
