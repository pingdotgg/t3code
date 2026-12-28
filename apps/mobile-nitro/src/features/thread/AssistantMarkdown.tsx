import type { CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import { codexArtifactTemplatePresentationLabel } from "@t3tools/shared/codexArtifactTemplatesCopy";
import { splitCodexArtifactTemplateMarkdown } from "@t3tools/shared/codexMarkdownDirectives";
import { type ComponentProps, useMemo } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useTheme } from "../../ui/theme.ts";
import { findMarkdownReferenceDefinitions } from "../forge/ForgeMarkdown.tsx";
import { MessageMarkdown } from "./MessageMarkdown.tsx";

function ArtifactTemplateName(props: { readonly template: CodexArtifactTemplate }) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View layout={{ gap: 2 }}>
      <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
        {props.template.displayName}
      </Text>
      <Text fontSize={12} color={theme.secondary}>
        {codexArtifactTemplatePresentationLabel(props.template.artifactKind, m)}
      </Text>
    </View>
  );
}

function markdownSegments(text: string) {
  const segments = splitCodexArtifactTemplateMarkdown(text);
  if (segments.length === 1) return segments;
  // Each segment renders as its own document, so it leads with the whole text's link references.
  const definitions = findMarkdownReferenceDefinitions(text).join("\n");
  if (definitions === "") return segments;
  return segments.map((segment) =>
    segment.kind === "markdown" && segment.markdown.includes("[")
      ? { ...segment, markdown: `${definitions}\n\n${segment.markdown}` }
      : segment,
  );
}

/** Markdown an agent wrote, with each template Codex saved shown by its name and kind. */
export function AssistantMarkdown(props: ComponentProps<typeof MessageMarkdown>) {
  const segments = useMemo(() => markdownSegments(props.text), [props.text]);
  return segments.map((segment, index) => {
    if (segment.kind === "artifact-template") {
      return <ArtifactTemplateName key={segment.sourceOffset} template={segment.template} />;
    }
    if (segment.markdown.trim() === "") return null;
    return (
      <MessageMarkdown
        key={segment.sourceOffset}
        {...props}
        text={segment.markdown}
        streaming={props.streaming === true && index === segments.length - 1}
      />
    );
  });
}
