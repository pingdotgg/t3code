import { markdownWithCodexArtifactTemplateNames } from "@t3tools/shared/codexArtifactTemplatesMarkdown";
import { type ComponentProps, useMemo } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { MessageMarkdown } from "./MessageMarkdown.tsx";

/** Markdown an agent wrote, with each template Codex saved shown by its name and kind. */
export function AssistantMarkdown(props: ComponentProps<typeof MessageMarkdown>) {
  const m = useMessages();
  const text = useMemo(
    () => markdownWithCodexArtifactTemplateNames(props.text, m),
    [props.text, m],
  );
  return <MessageMarkdown {...props} text={text} />;
}
