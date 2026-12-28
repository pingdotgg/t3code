import { useAtomValue } from "@effect/atom-react";
import {
  groupListeningProcesses,
  type ListeningProcess,
  listeningPortUrl,
  portLabel,
} from "@t3tools/client-runtime/listening-ports";
import { atomCommandFailureMessage, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthPreviewOperateScope, AuthTerminalReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { DeferredSpinner } from "../../components/DeferredSpinner.tsx";
import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { formatQueryError } from "../../state/forge.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { useEnvironmentPreviewTunnelOff } from "../../state/preview.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirmAlert } from "../../ui/uikit.ts";
import { openLocalPreview } from "../browser/openLocalPreview.ts";
import { CopyButton } from "../thread/CopyButton.tsx";
import { FieldRow, Note } from "./controls.tsx";

export function ListeningPorts({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
}) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const m = useMessages();
  const theme = useTheme();
  const foreground = useAppForeground();
  const focused = useIsFocused();
  const canRead = useEnvironmentScope(environmentId, AuthTerminalReadScope);
  const canKill = useAtomValue(serverEnvironment.killPort.permissionAtom(environmentId));
  const tunnelOff = useEnvironmentPreviewTunnelOff(environmentId);
  const canOpen = useEnvironmentScope(environmentId, AuthPreviewOperateScope) && !tunnelOff;
  const thread = useOptionalAtomValue(
    threadId ? environmentThreadShells.quietThreadShellAtom({ environmentId, threadId }) : null,
  );
  const context = thread
    ? { threadId, projectId: thread.projectId, worktreePath: thread.worktreePath }
    : null;
  const atom = serverEnvironment.listeningPorts({ environmentId, input: {} });
  const result = useOptionalAtomValue(canRead && foreground && focused ? atom : null);
  const entries = result && AsyncResult.getOrElse(result, () => null);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState<number | null>(null);
  const kill = async ({ primary, ports }: ListeningProcess) => {
    const { port, pid, processName, startedAt } = primary;
    const warning = m(
      msg`Stop ${{ name: processName }} (PID ${{ pid: String(pid) }})? This closes all ports served by this process.`,
    );
    if (
      !(await confirmAlert({
        title: m(msg("Stop process?")),
        message: [warning, ports.map(({ port }) => `:${port}`).join(", ")].join("\n\n"),
        confirmTitle: m(msg("Stop process")),
        destructive: true,
      }))
    )
      return;
    setBusy(pid);
    const response = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.killPort,
      { environmentId, input: { port, pid, startedAt, processName } },
      { reportFailure: false },
    );
    setBusy(null);
    if (response._tag === "Failure")
      alert(m(msg("Could not stop server")), atomCommandFailureMessage(response, m));
    appAtomRegistry.refresh(atom);
  };
  if (!canRead) return <Note>{m(msg("You don’t have permission to view listening ports."))}</Note>;
  if (result?._tag === "Failure")
    return (
      <GroupedSection problem={formatQueryError(result.cause, m)}>
        <GroupedRow
          title={m(msg("Try again"))}
          icon="arrow.clockwise"
          onPress={() => appAtomRegistry.refresh(atom)}
        />
      </GroupedSection>
    );
  if (!entries) return <DeferredSpinner />;
  if (!entries.length)
    return <Note>{m(msg("No dev servers are listening on this environment."))}</Note>;
  const groups = groupListeningProcesses(entries, context, search);
  return (
    <View layout={{ gap: 16 }}>
      <GroupedSection>
        <FieldRow
          placeholder={m(msg("Search servers and ports"))}
          defaultValue={search}
          verbatim
          onChange={setSearch}
        />
      </GroupedSection>
      {groups.length === 0 && <Note>{m(msg("No matches on this host."))}</Note>}
      {groups.map((group) => (
        <GroupedSection key={group.title} title={m(group.title)} separated>
          {group.processes.map((process) => (
            <View
              key={process.primary.pid}
              layout={{ gap: 8, paddingHorizontal: 16, paddingVertical: 12 }}
            >
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <View layout={{ flex: 1, gap: 4 }}>
                  <Text
                    color={theme.foreground}
                    fontSize={16}
                    fontWeight="semibold"
                    numberOfLines={1}
                  >
                    {process.primary.processName}
                  </Text>
                  <Text color={theme.muted} fontSize={13} numberOfLines={0}>
                    {portLabel(process.primary)}
                  </Text>
                </View>
                {busy === process.primary.pid && <DeferredSpinner />}
                {canKill && (
                  <Button
                    label={m(msg({ context: "verb, button" })`Stop`)}
                    tone="danger"
                    compact
                    disabled={busy !== null}
                    onPress={() => void kill(process)}
                  />
                )}
              </View>
              {process.ports.map(({ port }) => {
                const url = listeningPortUrl(port);
                return (
                  <View key={port} layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <Text color={theme.foreground} fontSize={14}>{`:${port}`}</Text>
                    <CopyButton text={url} title={`${m(msg("Copy URL"))} · ${url}`} size={44} />
                    <View layout={{ flex: 1, flexDirection: "row", justifyContent: "flex-end" }}>
                      <Button
                        label={m(msg("Open preview"))}
                        compact
                        disabled={!canOpen}
                        onPress={() => openLocalPreview(navigation, { environmentId }, url)}
                      />
                    </View>
                  </View>
                );
              })}
            </View>
          ))}
        </GroupedSection>
      ))}
    </View>
  );
}
