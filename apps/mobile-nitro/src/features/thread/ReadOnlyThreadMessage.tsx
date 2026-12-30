import { openUiFencesToMarkdown } from "@t3tools/openui/toMarkdown";
import { markdownWithCodexArtifactTemplateNames } from "@t3tools/shared/codexArtifactTemplatesMarkdown";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useTheme } from "../../ui/theme.ts";
import { Markdown } from "../markdown/Markdown.tsx";
import { GuestBubbleTint, GuestMessageName } from "./guestMessageStyle.tsx";

/** What the agent wrote, where the thread's own environment can't be reached. */
export function ReadOnlyAgentMessage(props: { readonly text: string }) {
  const m = useMessages();
  return (
    <Markdown
      text={markdownWithCodexArtifactTemplateNames(openUiFencesToMarkdown(props.text), m)}
    />
  );
}

/** A person's message. `commenter` wrote it for the people in the thread, not the agent. */
export function ReadOnlyUserMessage(props: {
  readonly text: string;
  readonly commenter?: string | undefined;
}) {
  const theme = useTheme();
  return (
    <View layout={{ alignSelf: "flex-end", alignItems: "flex-end", marginLeft: 40, gap: 4 }}>
      {props.commenter === undefined ? null : <GuestMessageName name={props.commenter} comment />}
      <View
        layout={{ paddingLeft: 14, paddingRight: 14, paddingTop: 10, paddingBottom: 10 }}
        style={{ background: theme.userBubble, cornerRadius: 20 }}
      >
        {props.commenter === undefined ? null : <GuestBubbleTint />}
        <Text fontSize={14} color={theme.userBubbleForeground} numberOfLines={0}>
          {props.text}
        </Text>
      </View>
    </View>
  );
}
