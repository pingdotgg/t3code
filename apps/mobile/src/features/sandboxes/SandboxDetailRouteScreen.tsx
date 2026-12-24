import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  formatSandboxUrlDisplayHost,
  normalizeSandboxPublishedUrls,
} from "@t3tools/shared/sandbox/controlPlane";
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { useThreadShells } from "../../state/entities";
import { sandboxNameScriptAtom } from "../../state/preferences";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { leaveSettingsPage } from "../settings/settings-navigation";
import { SandboxOperationCard } from "./SandboxOperationCard";
import { sandboxRepoLabel, sandboxStatusLabel } from "./sandbox-presentation";
import { useSandboxActions, useSandboxConnections } from "./useSandboxActions";
import { useSandboxHost } from "./useSandboxHost";
import { useSandboxStatus } from "./useSandboxStatus";

const VISIBLE_CHATS = 10;

export function SandboxDetailRouteScreen({ route }: StaticScreenProps<{ readonly name: string }>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const selectDetail = useSelectWorkspaceDetail();
  const { host } = useSandboxHost();
  const hostId = host?.environmentId ?? null;
  const status = useSandboxStatus(hostId);
  const actions = useSandboxActions(hostId);
  const connectionOf = useSandboxConnections();
  const threadShells = useThreadShells();
  const [now] = useState(Date.now);
  const name = route.params.name;
  const sandboxNameScript = useAtomValue(sandboxNameScriptAtom);
  const sandbox = status.data?.sandboxes.find((candidate) => candidate.name === name) ?? null;
  const connection = connectionOf({
    name,
    sshHost: sandbox?.sshHost ?? null,
    ...(sandbox?.s3EnvironmentId !== undefined ? { s3EnvironmentId: sandbox.s3EnvironmentId } : {}),
  });
  const chats = threadShells
    .filter(
      (thread) => thread.environmentId === connection.environmentId && thread.archivedAt === null,
    )
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, VISIBLE_CHATS);
  const disabled = !actions.canOperate || actions.busy;
  const awake = sandbox?.status === "awake";
  const urls = normalizeSandboxPublishedUrls(sandbox?.urls);

  return (
    <SettingsScreen title={displaySandboxName(name, sandboxNameScript)}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SandboxOperationCard />
        {sandbox === null ? (
          <Text className="px-2 text-base text-foreground-muted">
            {status.error ??
              (status.data ? gt`This sandbox no longer exists.` : gt`Loading sandbox…`)}
          </Text>
        ) : (
          <>
            <SettingsSection>
              <ListRowLayout label={gt`Status`} detail={sandboxStatusLabel(sandbox, m)} />
              <ListRowLayout
                label={gt`This device`}
                detail={connection.connected ? gt`Connected` : gt`Not connected`}
              />
              <ListRowLayout label={gt`Profile`} detail={sandbox.profile} />
              {sandbox.provider ? (
                <ListRowLayout label={gt`Runs on`} detail={sandbox.provider} />
              ) : null}
              {sandbox.repo ? (
                <ListRowLayout label={gt`Repository`} detail={sandboxRepoLabel(sandbox.repo)} />
              ) : null}
              {sandbox.branch ? <ListRowLayout label={gt`Branch`} detail={sandbox.branch} /> : null}
              {sandbox.owner ? <ListRowLayout label={gt`Owner`} detail={sandbox.owner} /> : null}
            </SettingsSection>

            <SettingsSection>
              <ListActionRow
                icon="square.and.pencil"
                label={
                  connection.connected
                    ? gt`New thread`
                    : awake
                      ? gt`Connect & open`
                      : gt`Wake & open`
                }
                disabled={disabled}
                onPress={() => void actions.open(sandbox)}
              />
              {awake ? (
                <ListActionRow
                  icon="moon"
                  label={gt`Sleep`}
                  description={gt`Stops the sandbox and keeps its files. Waking it brings it back.`}
                  disabled={disabled}
                  onPress={() => void actions.sleep(sandbox)}
                />
              ) : null}
              {urls.map((entry) => (
                <ListActionRow
                  key={entry.url}
                  icon="safari"
                  label={urls.length > 1 ? gt`Open ${{ name: entry.name }}` : gt`Open URL`}
                  description={formatSandboxUrlDisplayHost(entry.url)}
                  onPress={() => void tryOpenExternalUrl(entry.url, "external-link")}
                />
              ))}
              {sandbox.sshHost ? (
                <ListActionRow
                  icon="doc.on.doc"
                  label={gt`Copy SSH command`}
                  description={`ssh ${sandbox.sshHost}`}
                  onPress={() => actions.copySshCommand(sandbox)}
                />
              ) : null}
            </SettingsSection>

            <SettingsSection title={gt`Chats`}>
              {chats.length === 0 ? (
                <Text className="p-4 text-base text-foreground-muted">
                  {connection.environmentId === null ? (
                    <T>Open this sandbox to connect it and start a thread in it.</T>
                  ) : (
                    <T>No chats in this sandbox yet.</T>
                  )}
                </Text>
              ) : (
                chats.map((thread) => (
                  <ListRow
                    key={thread.id}
                    label={thread.title}
                    detail={formatCompactRelativeTime(thread.updatedAt, m, now)}
                    onPress={() =>
                      selectDetail({
                        name: "Thread",
                        params: {
                          environmentId: String(thread.environmentId),
                          threadId: String(thread.id),
                        },
                      })
                    }
                  />
                ))
              )}
            </SettingsSection>

            <SettingsSection>
              <ListActionRow
                icon="trash"
                tone="danger"
                label={gt`Remove sandbox`}
                disabled={disabled}
                onPress={() =>
                  actions.remove(sandbox, () => {
                    if (navigation.isFocused()) {
                      leaveSettingsPage(navigation, workspaceHasColumns(), "SettingsSandboxes");
                    }
                  })
                }
              />
            </SettingsSection>
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
