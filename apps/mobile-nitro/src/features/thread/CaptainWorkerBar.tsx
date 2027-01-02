import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { CaptainAvatar } from "./CaptainAvatar.tsx";

/** apps/mobile's CaptainWorkerBar: tops the composer of a thread a captain runs. */
export function CaptainWorkerBar(props: {
  readonly captainThread: Pick<EnvironmentThreadShell, "environmentId" | "captain" | "title">;
  readonly onOpenCaptain: () => void;
  /** Absent when the captain cannot give this thread back. */
  readonly onRemove?: (() => void) | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { environmentId, captain, title } = props.captainThread;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 12,
        paddingRight: 4,
      }}
    >
      {captain?.avatarAttachmentId ? (
        <CaptainAvatar
          environmentId={environmentId}
          attachmentId={captain.avatarAttachmentId}
          size={32}
        />
      ) : null}
      <View layout={{ flex: 1, minWidth: 0 }}>
        <Text fontSize={14} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
          {title}
        </Text>
        <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
          {m(msg("Runs this thread"))}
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
        label={m(msg("Ask the captain"))}
        tone="secondary"
        compact
        onPress={props.onOpenCaptain}
      />
    </View>
  );
}
