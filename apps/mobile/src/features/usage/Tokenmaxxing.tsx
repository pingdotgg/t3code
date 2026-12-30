import { useAtomValue } from "@effect/atom-react";
import {
  tokenmaxxingPanel,
  tokenmaxxingState,
  type TokenmaxxingUsage,
} from "@t3tools/client-runtime/state/tokenmaxxing";
import { useMessages } from "gt-react-native";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";

export function Tokenmaxxing(usage: TokenmaxxingUsage) {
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
    <View className="gap-3 rounded-2xl bg-grouped-card p-4">
      <Button
        label={[panel.title, panel.account].filter(Boolean).join(" · ")}
        icon={panel.expanded ? "chevron.up" : "chevron.down"}
        tone="text"
        loading={panel.busy}
        onPress={panel.toggle}
      />
      {panel.expanded && (
        <>
          <Text textRole="body">{panel.prompt}</Text>
          <View className="flex-row flex-wrap gap-2">
            {panel.targets.map((host) => (
              <Button
                size="compact"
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
              <Text textRole="body">{panel.preview}</Text>
              <Text textRole="footnote">{panel.machines}</Text>
              <Text textRole="footnote">{panel.models}</Text>
            </>
          )}
          <Text textRole="footnote" className="text-foreground-muted">
            {panel.disclosure}
          </Text>
          {panel.problem && <Text textRole="body">{panel.problem}</Text>}
          <View className="flex-row flex-wrap items-center gap-2">
            {panel.actions.map((action) => (
              <Button
                key={action.label}
                size="compact"
                label={action.label}
                tone={action.primary ? "primary" : "secondary"}
                onPress={action.execute}
              />
            ))}
            {panel.synced && <Text textRole="footnote">{panel.synced}</Text>}
          </View>
        </>
      )}
    </View>
  );
}
