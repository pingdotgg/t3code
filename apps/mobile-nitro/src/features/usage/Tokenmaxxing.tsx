import { useAtomValue } from "@effect/atom-react";
import {
  tokenmaxxingPanel,
  tokenmaxxingState,
  type TokenmaxxingUsage,
} from "@t3tools/client-runtime/state/tokenmaxxing";
import { Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";

export function Tokenmaxxing(usage: TokenmaxxingUsage) {
  const theme = useTheme();
  const m = useMessages();
  const state = useAtomValue(tokenmaxxingState);
  const reporters = useAtomValue(serverEnvironment.tokenmaxxingReporters(usage.environments));
  if (!reporters.length) return null;
  const panel = tokenmaxxingPanel(
    appAtomRegistry,
    serverEnvironment.tokenmaxxing,
    reporters,
    state,
    usage,
    m,
  );
  return (
    <View layout={{ gap: 12, padding: 16 }}>
      <Button
        label={[panel.title, panel.account].filter(Boolean).join(" · ")}
        icon={panel.expanded ? "chevron.up" : "chevron.down"}
        tone="text"
        disabled={panel.busy}
        onPress={panel.toggle}
      />
      {panel.expanded && (
        <>
          <Text fontSize={15} color={theme.foreground} numberOfLines={0}>
            {panel.prompt}
          </Text>
          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {panel.targets.map((host) => (
              <Button
                compact
                key={host.environmentId}
                label={host.label}
                tone={host.selected ? "primary" : "secondary"}
                disabled={panel.busy}
                onPress={host.choose}
              />
            ))}
          </View>
          {panel.preview && (
            <>
              <Text fontSize={15} color={theme.foreground} numberOfLines={0}>
                {panel.preview}
              </Text>
              <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                {panel.machines}
              </Text>
              <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                {panel.models}
              </Text>
            </>
          )}
          <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
            {panel.disclosure}
          </Text>
          {panel.problem && (
            <Text fontSize={14} color={theme.danger} numberOfLines={0}>
              {panel.problem}
            </Text>
          )}
          <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            {panel.actions.map((action) => (
              <Button
                key={action.label}
                compact
                label={action.label}
                tone={action.primary ? "primary" : "secondary"}
                onPress={action.execute}
              />
            ))}
            {panel.synced && (
              <Text fontSize={14} color={theme.secondary}>
                {panel.synced}
              </Text>
            )}
          </View>
        </>
      )}
    </View>
  );
}
