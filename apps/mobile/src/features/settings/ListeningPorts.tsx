import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import {
  groupListeningProcesses,
  type ListeningProcess,
  listeningPortUrl,
  portLabel,
} from "@t3tools/client-runtime/listening-ports";
import { atomCommandFailureMessage, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthPreviewOperateScope, AuthTerminalReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ListeningPortEntry } from "@t3tools/contracts/listeningPorts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { type TextInputInstance, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { DeferredSpinner } from "../../components/ui/DeferredSpinner";
import * as Dialog from "../../components/ui/Dialog";
import { ListSection } from "../../components/ui/ListSection";
import { SearchField } from "../../components/ui/SearchField";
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
  const searchRef = useRef<TextInputInstance>(null);
  const [search, setSearch] = useState("");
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
  const confirm = ({ primary, ports }: ListeningProcess) => {
    const warning = gt`Stop ${{ name: primary.processName }} (PID ${{ pid: String(primary.pid) }})? This closes all ports served by this process.`;
    void Dialog.confirm({
      title: gt`Stop process?`,
      message: [warning, ports.map(({ port }) => `:${port}`).join(", ")].join("\n\n"),
      confirmText: gt`Stop process`,
      destructive: true,
      onConfirm: () => void kill(primary),
    });
  };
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
  const groups = groupListeningProcesses(query.data, context, search);
  const searchLabel = gt`Search servers and ports`;
  return (
    <View className="gap-4">
      <View className="flex-row">
        <SearchField
          inputRef={searchRef}
          autoFocus={false}
          placeholder={searchLabel}
          accessibilityLabel={searchLabel}
          clearAccessibilityLabel={gt`Clear search`}
          value={search}
          onChangeText={setSearch}
        />
      </View>
      {groups.length === 0 && (
        <Text className="text-foreground-muted">{gt`No matches on this host.`}</Text>
      )}
      {groups.map((group) => (
        <ListSection key={group.title} title={m(group.title)} separated>
          {group.processes.map((process) => (
            <View key={process.primary.pid} className="gap-2 px-4 py-3">
              <View className="flex-row items-center gap-2">
                <View className="min-w-0 flex-1 gap-1">
                  <Text className="font-t3-semibold" numberOfLines={1}>
                    {process.primary.processName}
                  </Text>
                  <Text className="text-foreground-muted" textRole="footnote">
                    {portLabel(process.primary)}
                  </Text>
                </View>
                {canKill && (
                  <Button
                    label={gt({ context: "verb, button" })`Stop`}
                    accessibilityLabel={`${gt`Stop process`} · ${portLabel(process.primary)}`}
                    tone="danger"
                    size="compact"
                    loading={busy === process.primary.pid}
                    disabled={busy !== null}
                    onPress={() => confirm(process)}
                  />
                )}
              </View>
              {process.ports.map(({ port }) => {
                const url = listeningPortUrl(port);
                return (
                  <View key={port} className="flex-row items-center gap-2">
                    <Text className="font-mono">:{port}</Text>
                    <CopyTextButton
                      text={url}
                      accessibilityLabel={`${gt`Copy URL`} · ${url}`}
                      buttonSize={44}
                    />
                    <View className="min-w-0 flex-1 flex-row justify-end">
                      <Button
                        label={gt`Open preview`}
                        accessibilityLabel={`${gt`Open preview`} · ${url}`}
                        size="compact"
                        disabled={!canOpen}
                        onPress={() =>
                          navigation.navigate("ThreadLocalPreview", { environmentId, url })
                        }
                      />
                    </View>
                  </View>
                );
              })}
            </View>
          ))}
        </ListSection>
      ))}
    </View>
  );
}
