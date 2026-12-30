import { openUiFencesToMarkdown } from "@t3tools/openui/toMarkdown";
import { markdownWithCodexArtifactTemplateNames } from "@t3tools/shared/codexArtifactTemplatesMarkdown";
import { useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { GuestBubbleTint, GuestMessageName } from "./guestMessageStyle";

/** What the agent wrote, where the thread's own environment can't be reached. */
export function ReadOnlyAgentMessage(props: { readonly text: string }) {
  const styles = useMarkdownPreviewStyles();
  const m = useMessages();
  return (
    <SelectableMarkdownText
      markdown={markdownWithCodexArtifactTemplateNames(openUiFencesToMarkdown(props.text), m)}
      textStyle={styles.nativeTextStyle}
    />
  );
}

/** A person's message. `commenter` wrote it for the people in the thread, not the agent. */
export function ReadOnlyUserMessage(props: {
  readonly text: string;
  readonly commenter?: string | undefined;
}) {
  return (
    <View className="max-w-[88%] items-end self-end">
      {props.commenter === undefined ? null : <GuestMessageName name={props.commenter} comment />}
      <View className="rounded-[20px] bg-user-bubble px-3.5 py-2.5">
        {props.commenter === undefined ? null : <GuestBubbleTint />}
        <Text selectable className="text-sm text-user-bubble-foreground">
          {props.text}
        </Text>
      </View>
    </View>
  );
}
