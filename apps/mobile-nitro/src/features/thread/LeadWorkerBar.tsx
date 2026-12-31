import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";

/** apps/mobile's LeadWorkerBar: tops the composer of a thread a lead runs. */
export function LeadWorkerBar(props: {
  readonly leadTitle: string;
  readonly onOpenLead: () => void;
  /** Absent when the lead cannot give this thread back. */
  readonly onRemove?: (() => void) | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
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
      <View layout={{ flex: 1, minWidth: 0 }}>
        <Text fontSize={14} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
          {props.leadTitle}
        </Text>
        <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
          {m(msg("Runs this thread"))}
        </Text>
      </View>
      {props.onRemove === undefined ? null : (
        <Button
          label={m(msg({ context: "takes a thread back from its lead" })`Remove`)}
          tone="text"
          compact
          onPress={props.onRemove}
        />
      )}
      <Button label={m(msg("Ask the lead"))} tone="secondary" compact onPress={props.onOpenLead} />
    </View>
  );
}
