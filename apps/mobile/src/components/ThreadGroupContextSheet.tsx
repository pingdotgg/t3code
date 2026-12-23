import {
  threadGroupCountLabel,
  type ThreadGroupMember,
} from "@t3tools/client-runtime/user-message";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react-native";
import { Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { IconButton } from "./ui/IconButton";
import { ListActionRow } from "./ui/ListActionRow";
import { ListSection } from "./ui/ListSection";
import { Sheet } from "./ui/Sheet";

/** The threads behind one group chip, each one opened or (in a draft) taken out on its own. */
export function ThreadGroupContextSheet(props: {
  readonly name: string;
  readonly members: ReadonlyArray<ThreadGroupMember>;
  readonly onClose: () => void;
  readonly onOpenThread: (thread: ScopedThreadRef) => void;
  readonly onRemoveMember?: (member: ThreadGroupMember) => void;
  readonly onRemove?: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const insets = useSafeAreaInsets();
  return (
    <Sheet title={props.name} onClose={props.onClose}>
      <ScrollView
        contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 12,
          gap: 24,
          paddingBottom: Math.max(20, insets.bottom),
        }}
      >
        <ListSection title={threadGroupCountLabel(props.members.length, messages)}>
          {props.members.map((member) => (
            <View key={member.contextId} className="flex-row items-center">
              <View className="min-w-0 flex-1">
                <ListActionRow
                  icon="bubble.left"
                  label={member.title}
                  disabled={member.thread === null}
                  onPress={() => {
                    if (member.thread) props.onOpenThread(member.thread);
                  }}
                />
              </View>
              {props.onRemoveMember ? (
                <IconButton
                  icon="xmark"
                  accessibilityLabel={gt`Remove ${{ name: member.title }}`}
                  onPress={() => props.onRemoveMember?.(member)}
                />
              ) : null}
            </View>
          ))}
        </ListSection>
        {props.onRemove ? (
          <ListSection>
            <ListActionRow
              icon="trash"
              label={gt`Remove from draft`}
              tone="danger"
              onPress={props.onRemove}
            />
          </ListSection>
        ) : null}
      </ScrollView>
    </Sheet>
  );
}
