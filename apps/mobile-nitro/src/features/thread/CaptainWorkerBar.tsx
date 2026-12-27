import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ReadOnlyComposerBar } from "./ReadOnlyComposerBar.tsx";

/** apps/mobile's CaptainWorkerBar: a thread a captain runs takes no messages; its captain does. */
export function CaptainWorkerBar(props: {
  readonly captainTitle: string;
  /** The thread waits for the user, who answers in the captain's chat. */
  readonly needsYou: boolean;
  readonly onOpenCaptain: () => void;
  /** Absent when the captain cannot give this thread back. */
  readonly onRemove?: (() => void) | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <ReadOnlyComposerBar>
      <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text fontSize={14} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
          {props.captainTitle}
        </Text>
        <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
          {props.needsYou ? m(msg("Has a request for you")) : m(msg("Runs this thread"))}
        </Text>
      </View>
      {props.onRemove === undefined ? null : (
        <Button
          label={m(msg({ context: "takes a thread back from its captain" })`Remove`)}
          tone="text"
          compact
          onPress={props.onRemove}
        />
      )}
      <Button
        label={props.needsYou ? m(msg("Answer there")) : m(msg("Ask the captain"))}
        tone="secondary"
        compact
        onPress={props.onOpenCaptain}
      />
    </ReadOnlyComposerBar>
  );
}
