import {
  gatewayOffCopy,
  gatewayOffEnvironments,
  refreshToolsEnvironment,
  toolAddLock,
  toolRowNote,
  toolsLoading,
  type ToolRow,
  type ToolsEnvironment,
  unreadToolsEnvironments,
} from "@t3tools/client-runtime/tools-matrix";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { GATEWAY_OFF_MESSAGES, offersMcpSignIn } from "@t3tools/client-runtime/tools-settings";
import type { EnvironmentId } from "@t3tools/contracts";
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
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { openMcpSignInSheet } from "../thread/McpSignInSheet.tsx";
import { ActionRow, Note, SettingsPage } from "./controls.tsx";
import { EnvironmentMatrix, MatrixListRow } from "./EnvironmentMatrix.tsx";
import { useSettingsEnvironmentMenu } from "./EnvironmentPicker.tsx";
import { startMcpServerEditor } from "./mcpServerEditor.ts";
import { useTools } from "./tools.ts";

export const TOOLS_TITLE = msg("Tools");

/**
 * apps/mobile's Settings → Tools: every MCP server once, with its state on each environment. A
 * server's page holds what can be done with it.
 */
export function ToolsScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { environments, online, rows, projectSelected } = useTools();
  const addable = online.filter(
    (environment) => toolAddLock(environment, projectSelected) === null,
  );
  const addLock =
    addable.length > 0 || online[0] === undefined || online[0].settings === null
      ? null
      : toolAddLock(online[0], projectSelected);
  const open = (serverKey: string) => navigation.push("ToolsServer", { serverKey });
  const onAdded = useAddedServerSignIn(rows, open);
  const gatewayOff = gatewayOffEnvironments(online).length > 0;
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(TOOLS_TITLE) }}
        {...(environmentMenu.filters === null ? {} : { filters: environmentMenu.filters })}
      />
      <SettingsPage lazy>
        {online.length === 0 ? (
          <Note key="none">
            {m(msg("Use the filter above to select a connected environment."))}
          </Note>
        ) : null}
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
            {...(addLock === null ? {} : { footer: m(addLock) })}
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
        {gatewayOff ? <GatewayOffSection key="gateway" environments={online} /> : null}
      </SettingsPage>
    </View>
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

/** Says the Labs gateway is off where that affects a sign-in, and opens Labs. */
export function GatewayOffSection(props: {
  readonly environments: ReadonlyArray<ToolsEnvironment>;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const affected = gatewayOffEnvironments(props.environments);
  if (affected.length === 0) return null;
  return (
    <GroupedSection
      footer={m(
        props.environments.length === 1
          ? GATEWAY_OFF_MESSAGES[affected[0]!.impact]
          : gatewayOffCopy(affected.map(({ environment }) => environment)),
      )}
    >
      <ActionRow
        icon="flask"
        title={m(msg("Open Labs"))}
        onPress={() => navigation.navigate("Labs")}
      />
    </GroupedSection>
  );
}

/**
 * Signs in to a server that was just added at an address, once its environment reports that it
 * offers one. Added to several, its page opens instead, where each environment signs in by itself.
 */
export function useAddedServerSignIn(
  rows: ReadonlyArray<ToolRow>,
  openServer: (key: string) => void,
) {
  const [added, setAdded] = useState<{
    readonly name: string;
    readonly environmentId: EnvironmentId;
  } | null>(null);
  const cell = rows
    .find((row) => row.key === added?.name)
    ?.cells.find(({ environment }) => environment.environmentId === added?.environmentId);
  const reported = cell?.gateway !== undefined;
  const offers = cell?.gateway !== undefined && offersMcpSignIn(cell.gateway);
  const [signIn, setSignIn] = useState<typeof added>(null);
  if (added !== null && reported) {
    setAdded(null);
    if (offers) setSignIn(added);
  }
  useEffect(() => {
    if (signIn === null) return;
    openMcpSignInSheet({
      environmentId: signIn.environmentId,
      target: { gateway: true, server: signIn.name },
    });
  }, [signIn]);
  return (name: string, environmentIds: ReadonlyArray<EnvironmentId>) => {
    if (environmentIds.length === 1) setAdded({ name, environmentId: environmentIds[0]! });
    else openServer(name);
  };
}
