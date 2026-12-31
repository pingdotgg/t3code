import {
  ADDED_SIGN_IN_LIMIT_MS,
  addedServerReport,
  gatewayOffNote,
  refreshToolsEnvironment,
  toolAddLock,
  toolRowNote,
  toolsLoading,
  type ToolsEnvironment,
  unreadToolsEnvironments,
} from "@t3tools/client-runtime/tools-matrix";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  BUILT_IN_TOOLS_TITLE,
  builtInToolsFooter,
  builtInToolsSettings,
} from "@t3tools/client-runtime/tools-settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useEffect, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { McpServerIcon } from "../../ui/McpServerIcon.tsx";
import { isMcpSignInSheetOpen, openMcpSignInSheet } from "../thread/McpSignInSheet.tsx";
import { ActionRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";
import { EnvironmentMatrix, MatrixListRow } from "./EnvironmentMatrix.tsx";
import { SettingsFilterBar } from "./EnvironmentPicker.tsx";
import { startMcpServerEditor } from "./mcpServerEditor.ts";
import { ScopedSettingSwitch } from "./ScopedSettingSwitch.tsx";
import { toolCommands, useTools, useToolsEnvironment } from "./tools.ts";

export const TOOLS_TITLE = msg("Tools");

/**
 * apps/mobile's Settings → Tools: every MCP server once, with its state on each environment. A
 * server's page holds what can be done with it.
 */
export function ToolsScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environments, online, rows, projectSelected } = useTools();
  const builtInTools = builtInToolsSettings(online, projectSelected);
  const addable = online.filter(
    (environment) => toolAddLock(environment, projectSelected) === null,
  );
  const addLock =
    addable.length > 0 || online[0] === undefined || online[0].settings === null
      ? null
      : toolAddLock(online[0], projectSelected);
  const open = (serverKey: string, everywhere = false) =>
    navigation.push("ToolsServer", { serverKey, everywhere });
  const onAdded = useAddedServerSignIn(environments, open);
  const footer = [addLock, gatewayOffNote(online)].flatMap((line) => line ?? []);
  return (
    <View layout={{ flex: 1 }}>
      <SettingsFilterBar title={m(TOOLS_TITLE)} />
      <SettingsPage lazy>
        {online.length === 0 ? (
          <Note key="none">
            {m(msg("Use the filter above to select a connected environment."))}
          </Note>
        ) : null}
        {builtInTools === null ? null : renderBuiltInToolsSections(builtInTools, m)}
        {unreadToolsEnvironments(environments).length > 0 ? (
          <UnreadToolsSection key="unread" environments={environments} />
        ) : null}
        {online.length === 0 ? null : (
          <EnvironmentMatrix
            key="servers"
            rows={rows}
            environments={online}
            renderIcon={(row) => <McpServerIcon icon={row.icon} command={row.command} />}
            note={(row) => toolRowNote(row, online)}
            onOpen={(row) => open(row.key)}
            {...(footer.length === 0 ? {} : { footer: footer.map((line) => m(line)).join("\n") })}
          >
            {rows.length > 0 ? null : (
              <MatrixListRow
                key="empty"
                dimmed
                title={
                  toolsLoading(online)
                    ? m(msg("Checking your MCP servers…"))
                    : m(msg("No MCP servers"))
                }
              />
            )}
            <ActionRow
              key="add"
              icon="plus"
              title={m(msg("Add server"))}
              disabled={addable.length === 0}
              onPress={() => {
                startMcpServerEditor({
                  mode: { kind: "add" },
                  environmentIds: addable.map(({ environmentId }) => environmentId),
                  onAdded,
                });
                navigation.navigate("McpServer");
              }}
            />
          </EnvironmentMatrix>
        )}
      </SettingsPage>
    </View>
  );
}

function renderBuiltInToolsSections(
  {
    master,
    groupsDisabled,
    groupNote,
    sections,
  }: NonNullable<ReturnType<typeof builtInToolsSettings<ToolsEnvironment>>>,
  m: ReturnType<typeof useMessages>,
) {
  const renderSwitch = (row: typeof master) => (
    <ScopedSettingSwitch
      key={row.key}
      title={m(row.label)}
      {...(row.description === null ? {} : { description: m(row.description) })}
      targets={row.targets}
      write={(environment, checked) =>
        toolCommands(environment.environmentId).save(row.patch(checked))
      }
    />
  );
  return (
    <>
      <GroupedSection title={m(BUILT_IN_TOOLS_TITLE)} footer={builtInToolsFooter(groupNote, m)}>
        {renderSwitch(master)}
      </GroupedSection>
      {sections.map(({ id, title, rows }) => (
        <GroupedSection key={id} separated title={m(title)}>
          {rows.map((row) =>
            groupsDisabled ? (
              <ToggleRow
                key={row.key}
                title={m(row.label)}
                {...(row.description === null ? {} : { description: m(row.description) })}
                value={false}
                disabled
                onChange={() => {}}
              />
            ) : (
              renderSwitch(row)
            ),
          )}
        </GroupedSection>
      ))}
    </>
  );
}

/** The environments whose servers couldn't be read, each with a way to try again. */
export function UnreadToolsSection(props: {
  readonly environments: ReadonlyArray<ToolsEnvironment>;
}) {
  const m = useMessages();
  const named = props.environments.length > 1;
  return (
    <GroupedSection separated>
      {unreadToolsEnvironments(props.environments).map(({ environment, error, pending, title }) => (
        <MatrixListRow
          key={environment.environmentId}
          title={named ? environment.label : m(title)}
          note={{
            tone: "muted",
            text: [
              ...(named ? [m(title)] : []),
              errorDisplayMessage(error, m) ?? m(msg("The environment request failed.")),
            ].join("\n"),
          }}
          action={pending ? m(msg("Checking…")) : m(msg("Try again"))}
          disabled={pending}
          onPress={() => refreshToolsEnvironment(appAtomRegistry, serverEnvironment, environment)}
        />
      ))}
    </GroupedSection>
  );
}

/**
 * Signs in to a server that was just added at an address, once its environment reports that it
 * offers one. Added to several, its page opens instead, where each environment signs in by itself.
 * A sign-in the user has open, or a screen they moved on to, is never interrupted.
 */
export function useAddedServerSignIn(
  shown: ReadonlyArray<ToolsEnvironment>,
  openServer: (key: string, everywhere: boolean) => void,
) {
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const [added, setAdded] = useState<{
    readonly name: string;
    readonly environmentId: EnvironmentId;
  } | null>(null);
  const [signIn, setSignIn] = useState<typeof added>(null);
  const environment = useToolsEnvironment(added?.environmentId ?? null);
  const report = added === null ? "waiting" : addedServerReport(environment, added.name);
  if (added !== null && report !== "waiting") {
    setAdded(null);
    if (report === "sign-in") setSignIn(added);
  }
  useEffect(() => {
    if (added === null) return;
    const timer = setTimeout(() => setAdded(null), ADDED_SIGN_IN_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [added]);
  useEffect(() => {
    if (signIn === null || !navigation.isFocused() || isMcpSignInSheetOpen()) return;
    openMcpSignInSheet({
      environmentId: signIn.environmentId,
      target: { gateway: true, server: signIn.name },
    });
  }, [signIn, navigation]);
  return (name: string, environmentIds: ReadonlyArray<EnvironmentId>) => {
    if (environmentIds.length === 1) {
      setAdded({ name, environmentId: environmentIds[0]! });
      return;
    }
    if (!navigation.isFocused()) return;
    openServer(
      name,
      environmentIds.some((id) => !shown.some(({ environmentId }) => environmentId === id)),
    );
  };
}
