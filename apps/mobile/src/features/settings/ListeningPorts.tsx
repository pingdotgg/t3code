import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import {
  groupListeningPorts,
  listeningPortUrl,
  portLabel,
} from "@t3tools/client-runtime/listening-ports";
import { atomCommandFailureMessage, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthPreviewOperateScope, AuthTerminalReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ListeningPortEntry } from "@t3tools/contracts/listeningPorts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { DeferredSpinner } from "../../components/ui/DeferredSpinner";
import * as Dialog from "../../components/ui/Dialog";
import { ListSection } from "../../components/ui/ListSection";
import { useAppForeground } from "../../lib/appState";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentPreviewTunnelOff, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { CopyTextButton } from "../threads/CopyTextButton";

export function ListeningPorts({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
}) {
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const foreground = useAppForeground();
  const focused = useIsFocused();
  const canRead = useEnvironmentScope(environmentId, AuthTerminalReadScope);
  const canKill = useAtomValue(serverEnvironment.killPort.permissionAtom(environmentId));
  const tunnelOff = useEnvironmentPreviewTunnelOff(environmentId);
  const canOpen = useEnvironmentScope(environmentId, AuthPreviewOperateScope) && !tunnelOff;
  const thread = useQuietThreadShell(threadId ? { environmentId, threadId } : null);
  const context = thread
    ? { threadId, projectId: thread.projectId, worktreePath: thread.worktreePath }
    : null;
  const query = useEnvironmentQuery(
    canRead && foreground && focused
      ? serverEnvironment.listeningPorts({ environmentId, input: {} })
      : null,
  );
  const [busy, setBusy] = useState<number | null>(null);
  const kill = async ({ port, pid, startedAt, processName }: ListeningPortEntry) => {
    setBusy(pid);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.killPort,
      { environmentId, input: { port, pid, startedAt, processName } },
      { reportFailure: false },
    );
    setBusy(null);
    if (result._tag === "Failure")
      Dialog.alert(gt`Could not stop server`, atomCommandFailureMessage(result, m));
    query.refresh();
  };
  const confirm = (entry: ListeningPortEntry) =>
    void Dialog.confirm({
      title: gt`Kill port ${{ port: String(entry.port) }}?`,
      message: gt`Stop ${{ name: entry.processName }} (PID ${{ pid: String(entry.pid) }})? This closes all ports served by this process.`,
      confirmText: gt`Kill port`,
      destructive: true,
      onConfirm: () => void kill(entry),
    });
  if (!canRead) return <Text>{gt`You don’t have permission to view listening ports.`}</Text>;
  if (query.error)
    return (
      <ListSection problem={query.error}>
        <Button label={gt`Try again`} onPress={query.refresh} />
      </ListSection>
    );
  if (!query.data) return <DeferredSpinner />;
  if (!query.data.length)
    return <Text>{gt`No dev servers are listening on this environment.`}</Text>;
  return (
    <View className="gap-4">
      {groupListeningPorts(query.data, context).map((group) => (
        <View key={m(group.title)} className="gap-2">
          <Text textRole="footnote" className="text-foreground-muted">
            {m(group.title)}
          </Text>
          {group.entries.map((entry) => {
            const url = listeningPortUrl(entry.port);
            return (
              <View
                key={`${entry.pid}:${entry.port}`}
                className="gap-2 border-t border-separator py-3"
              >
                <View className="flex-row items-center gap-2">
                  <Text className="px-2 py-1 font-mono">:{entry.port}</Text>
                  <View className="flex-1">
                    <Text className="font-t3-semibold" numberOfLines={1}>
                      {entry.processName}
                    </Text>
                    <Text className="text-foreground-muted" textRole="footnote" numberOfLines={1}>
                      {portLabel(entry)}
                    </Text>
                  </View>
                  <CopyTextButton text={url} accessibilityLabel={gt`Copy URL`} buttonSize={44} />
                </View>
                <View className="flex-row flex-wrap gap-2">
                  <Button
                    label={gt`Open preview`}
                    disabled={!canOpen}
                    onPress={() =>
                      navigation.navigate("ThreadLocalPreview", { environmentId, url })
                    }
                  />
                  {canKill && (
                    <Button
                      label={gt`Kill`}
                      tone="danger"
                      loading={busy === entry.pid}
                      disabled={busy !== null}
                      onPress={() => confirm(entry)}
                    />
                  )}
                </View>
              </View>
            );
          })}
        </View>
      ))}
    </View>
  );
}
