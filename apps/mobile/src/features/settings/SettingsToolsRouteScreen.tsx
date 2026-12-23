import {
  gatewayOffCopy,
  gatewayOffEnvironments,
  toolAddLock,
  toolRowNote,
  toolsLoading,
  type ToolRow,
  type ToolsEnvironment,
} from "@t3tools/client-runtime/tools-matrix";
import { GATEWAY_OFF_MESSAGES, offersMcpSignIn } from "@t3tools/client-runtime/tools-settings";
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { McpServerIcon } from "../../components/McpServerIcon";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { McpSignInSheet, type McpSignInTarget } from "../threads/McpSignInSheet";
import { EnvironmentMatrix } from "./components/EnvironmentMatrix";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { type McpServerForm, McpServerSheet } from "./McpServerSheet";
import { pushSettingsPage } from "./settings-navigation";
import { useTools } from "./tools";
import { UnreadToolsSection } from "./UnreadToolsSection";

/**
 * Settings → Tools: every MCP server once, with its state on each environment. A server's page
 * holds what can be done with it.
 */
export function SettingsToolsRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { environments, online, rows, projectSelected } = useTools();
  const [form, setForm] = useState<McpServerForm | null>(null);
  const addable = online.filter(
    (environment) => toolAddLock(environment, projectSelected) === null,
  );
  const addLock =
    addable.length > 0 || online[0] === undefined || online[0].settings === null
      ? null
      : toolAddLock(online[0], projectSelected);
  const open = (serverKey: string) =>
    pushSettingsPage(navigation, "SettingsToolsServer", { serverKey });
  const signIn = useAddedServerSignIn(rows, open);
  return (
    <SettingsScreen title={gt`Tools`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {online.length === 0 ? (
          <Text className="px-2 text-base text-foreground-muted">
            {gt`Use the filter above to select a connected environment.`}
          </Text>
        ) : (
          <>
            <UnreadToolsSection environments={environments} />
            <EnvironmentMatrix
              rows={rows}
              environments={online}
              renderIcon={(row) => <McpServerIcon icon={row.icon} command={row.command} />}
              note={(row) => toolRowNote(row, online)}
              onOpen={(row) => open(row.key)}
              {...(addLock === null ? {} : { footer: m(addLock) })}
            >
              {rows.length > 0 ? null : toolsLoading(online) ? (
                <View
                  accessibilityRole="progressbar"
                  className="min-h-14 flex-row items-center gap-3 px-4 py-3"
                >
                  <AppActivityIndicator size="small" />
                  <Text textRole="body" className="flex-1 text-foreground-muted">
                    {gt`Checking your MCP servers…`}
                  </Text>
                </View>
              ) : (
                <Text textRole="body" className="px-4 py-3 text-foreground-muted">
                  {gt`No MCP servers`}
                </Text>
              )}
              <ListActionRow
                icon="plus"
                label={gt`Add server`}
                disabled={addable.length === 0}
                onPress={() =>
                  setForm({
                    mode: { kind: "add" },
                    environmentIds: addable.map(({ environmentId }) => environmentId),
                  })
                }
              />
            </EnvironmentMatrix>
            <GatewayOffSection environments={online} />
          </>
        )}
      </ScrollView>
      {form === null ? null : (
        <McpServerSheet form={form} onAdded={signIn.added} onClose={() => setForm(null)} />
      )}
      {signIn.sheet}
    </SettingsScreen>
  );
}

/** Says the Labs gateway is off where that affects a sign-in, and opens Labs. */
export function GatewayOffSection(props: {
  readonly environments: ReadonlyArray<ToolsEnvironment>;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const affected = gatewayOffEnvironments(props.environments);
  if (affected.length === 0) return null;
  return (
    <SettingsSection
      footer={m(
        props.environments.length === 1
          ? GATEWAY_OFF_MESSAGES[affected[0]!.impact]
          : gatewayOffCopy(affected.map(({ environment }) => environment)),
      )}
    >
      <ListActionRow
        icon="flask"
        label={gt`Open Labs`}
        onPress={() => pushSettingsPage(navigation, "SettingsLabs")}
      />
    </SettingsSection>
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
  const [signingIn, setSigningIn] = useState<{
    readonly environmentId: EnvironmentId;
    readonly target: McpSignInTarget;
  } | null>(null);
  const cell = rows
    .find((row) => row.key === added?.name)
    ?.cells.find(({ environment }) => environment.environmentId === added?.environmentId);
  const reported = cell?.gateway !== undefined;
  const offers = cell?.gateway !== undefined && offersMcpSignIn(cell.gateway);
  if (added !== null && reported) {
    setAdded(null);
    if (offers) {
      setSigningIn({
        environmentId: added.environmentId,
        target: { gateway: true, server: added.name },
      });
    }
  }
  return {
    added: (name: string, environmentIds: ReadonlyArray<EnvironmentId>) => {
      if (environmentIds.length === 1) {
        setAdded({ name, environmentId: environmentIds[0]! });
      } else openServer(name);
    },
    start: (environmentId: EnvironmentId, target: McpSignInTarget) =>
      setSigningIn({ environmentId, target }),
    sheet:
      signingIn === null ? null : (
        <McpSignInSheet
          environmentId={signingIn.environmentId}
          target={signingIn.target}
          onClose={() => setSigningIn(null)}
        />
      ),
  };
}
