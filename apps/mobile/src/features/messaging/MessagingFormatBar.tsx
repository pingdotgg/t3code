import type { MessagingFormatAction } from "@t3tools/client-runtime/state/team-relay-messaging-formatting";
import { useGT } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";

import { type AppSymbolName, SymbolView } from "../../components/ui/AppSymbol";

/**
 * Compact Slack-style formatting and insert bar for the Ping composer.
 * Sits directly under the input row above the keyboard.
 */
export function MessagingFormatBar(props: {
  readonly canAttach: boolean;
  readonly canMention: boolean;
  readonly onAttach: () => void;
  readonly onMention: () => void;
  readonly onFormat: (action: MessagingFormatAction) => void;
}) {
  const gt = useGT();
  const actions: ReadonlyArray<{
    readonly id: MessagingFormatAction;
    readonly icon: AppSymbolName;
    readonly label: string;
  }> = [
    { id: "bold", icon: "bold", label: gt`Bold` },
    { id: "italic", icon: "italic", label: gt`Italic` },
    { id: "strike", icon: "strikethrough", label: gt`Strikethrough` },
    { id: "code", icon: "chevron.left.forwardslash.chevron.right", label: gt`Inline code` },
    { id: "link", icon: "link", label: gt`Insert link` },
    { id: "bulletList", icon: "list.bullet", label: gt`Bulleted list` },
    { id: "numberedList", icon: "list.number", label: gt`Numbered list` },
    { id: "codeBlock", icon: "curlybraces", label: gt`Code block` },
  ];

  return (
    <ScrollView
      horizontal
      keyboardShouldPersistTaps="always"
      showsHorizontalScrollIndicator={false}
      contentContainerClassName="flex-row items-center gap-1"
    >
      {props.canAttach ? (
        <FormatPill label={gt`Attach a file`} icon="paperclip" onPress={props.onAttach} />
      ) : null}
      {props.canMention ? (
        <FormatPill label={gt`Mention someone`} icon="at" onPress={props.onMention} />
      ) : null}
      {props.canAttach || props.canMention ? (
        <View className="mx-1 h-4 w-px bg-border-subtle" />
      ) : null}
      {actions.map((action) => (
        <FormatPill
          key={action.id}
          label={action.label}
          icon={action.icon}
          onPress={() => props.onFormat(action.id)}
        />
      ))}
    </ScrollView>
  );
}

function FormatPill(props: {
  readonly label: string;
  readonly icon: AppSymbolName;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      className="h-9 w-9 items-center justify-center rounded-lg active:bg-subtle"
    >
      <SymbolView name={props.icon} size={17} tintColorClassName="accent-foreground-secondary" />
    </Pressable>
  );
}
