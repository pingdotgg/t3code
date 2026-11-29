import { T, useGT } from "gt-react-native";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import type { VoiceOutboxItem } from "./voiceOutbox";
import { VoiceItemStatus } from "./VoiceMessageStatus";
import { voicePreviewText } from "./voiceThreadMessages";

/**
 * A recording sent from a new chat, shown as the chat's first message until the chat holds it,
 * so the screen never reads as an empty draft while the audio uploads.
 */
export function NewChatVoiceMessage(props: {
  readonly item: VoiceOutboxItem;
  /** Why the chat has not opened yet; null while it is opening. */
  readonly waitNote: string | null;
}) {
  const gt = useGT();
  const { item, waitNote } = props;
  const words = voicePreviewText(item.previewText);
  const settled = item.phase === "failed" || item.phase === "no-speech";
  return (
    <View className="w-full gap-2 px-4" testID="new-chat-voice-message">
      <View
        accessible
        accessibilityLabel={words ? `${gt("Voice message")}: ${words}` : gt("Voice message")}
        className="max-w-[85%] gap-1.5 self-end rounded-[20px] bg-user-bubble px-4 py-3"
      >
        <View className="flex-row items-center gap-1.5">
          <SymbolView
            name="mic"
            size={12}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
          <Text className="font-t3-medium text-xs text-user-bubble-foreground-muted">
            <T>Voice message</T>
          </Text>
        </View>
        {words ? (
          <Text className="text-base text-user-bubble-foreground" numberOfLines={8}>
            {words}
          </Text>
        ) : null}
      </View>
      <View className="flex-row justify-end">
        <VoiceItemStatus item={item} />
      </View>
      {settled ? null : (
        <Text
          accessibilityLiveRegion="polite"
          className="text-right text-xs text-foreground-muted"
          numberOfLines={3}
        >
          {waitNote ?? <T>Opening the chat…</T>}
        </Text>
      )}
    </View>
  );
}
