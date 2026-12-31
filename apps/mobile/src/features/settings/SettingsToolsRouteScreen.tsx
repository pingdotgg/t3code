import {
  ADDED_SIGN_IN_LIMIT_MS,
  addedServerReport,
  gatewayOffNote,
  toolAddLock,
  toolRowNote,
  toolsLoading,
  type ToolsEnvironment,
} from "@t3tools/client-runtime/tools-matrix";
import {
  BUILT_IN_TOOLS_TITLE,
  builtInToolsFooter,
  builtInToolsSettings,
} from "@t3tools/client-runtime/tools-settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { useIsFocused, useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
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
import { ScopedSettingSwitch } from "./components/ScopedSettingSwitch";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { type McpServerForm, McpServerSheet } from "./McpServerSheet";
import { pushSettingsPage } from "./settings-navigation";
import { toolCommands, useTools, useToolsEnvironment } from "./tools";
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
  const footer = [addLock, gatewayOffNote(online)].flatMap((line) => line ?? []);
  const open = (serverKey: string, everywhere = false) =>
    pushSettingsPage(navigation, "SettingsToolsServer", { serverKey, everywhere });
  const signIn = useAddedServerSignIn(environments, form !== null, open);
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
            <BuiltInToolsSection environments={online} projectSelected={projectSelected} />
            <UnreadToolsSection environments={environments} />
            <EnvironmentMatrix
              rows={rows}
              environments={online}
              renderIcon={(row) => <McpServerIcon icon={row.icon} command={row.command} />}
              note={(row) => toolRowNote(row, online)}
              onOpen={(row) => open(row.key)}
              {...(footer.length === 0 ? {} : { footer: footer.map((line) => m(line)).join("\n") })}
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

function BuiltInToolsSection(props: {
  readonly environments: ReadonlyArray<ToolsEnvironment>;
  readonly projectSelected: boolean;
}) {
  const m = useMessages();
  const builtInTools = builtInToolsSettings(props.environments, props.projectSelected);
  if (builtInTools === null) return null;
  const { master, groupsDisabled, groupNote, sections } = builtInTools;
  const renderSwitch = (row: typeof master) => (
    <ScopedSettingSwitch
      key={row.key}
      label={m(row.label)}
      {...(row.description === null ? {} : { description: m(row.description) })}
      targets={row.targets}
      write={(environment, checked) =>
        toolCommands(environment.environmentId).save(row.patch(checked))
      }
    />
  );
  return (
    <>
      <SettingsSection title={m(BUILT_IN_TOOLS_TITLE)} footer={builtInToolsFooter(groupNote, m)}>
        {renderSwitch(master)}
      </SettingsSection>
      {sections.map(({ id, title, rows }) => (
        <SettingsSection key={id} separated title={m(title)}>
          {rows.map((row) =>
            groupsDisabled ? (
              <SettingsSwitchRow
                key={row.key}
                label={m(row.label)}
                {...(row.description === null ? {} : { subtitle: m(row.description) })}
                value={false}
                disabled
                onValueChange={() => {}}
              />
            ) : (
              renderSwitch(row)
            ),
          )}
        </SettingsSection>
      ))}
    </>
  );
}

/**
 * Signs in to a server that was just added at an address, once its environment reports that it
 * offers one. Added to several, its page opens instead, where each environment signs in by itself.
 * A sign-in the user has open, or a screen they moved on to, is never interrupted.
 */
export function useAddedServerSignIn(
  shown: ReadonlyArray<ToolsEnvironment>,
  formOpen: boolean,
  openServer: (key: string, everywhere: boolean) => void,
) {
  const navigation = useNavigation();
  const focused = useIsFocused();
  const [added, setAdded] = useState<{
    readonly name: string;
    readonly environmentId: EnvironmentId;
  } | null>(null);
  const [signingIn, setSigningIn] = useState<{
    readonly environmentId: EnvironmentId;
    readonly target: McpSignInTarget;
    /** A new sheet for each request, so one that never appeared can't hold up the next. */
    readonly request: number;
    readonly shown: boolean;
  } | null>(null);
  const environment = useToolsEnvironment(added?.environmentId ?? null);
  const report = added === null ? "waiting" : addedServerReport(environment, added.name);
  // Kept until the form has left the screen, and until an opening sign-in turns out to be there.
  const settled = !formOpen && (signingIn === null || signingIn.shown);
  if (added !== null && (report === "none" || (report === "sign-in" && settled))) {
    setAdded(null);
    if (report === "sign-in" && signingIn === null && focused) {
      setSigningIn({
        environmentId: added.environmentId,
        target: { gateway: true, server: added.name },
        request: 0,
        shown: false,
      });
    }
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer ends a request no report answers
  useEffect(() => {
    if (added === null) return;
    const timer = setTimeout(() => setAdded(null), ADDED_SIGN_IN_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [added]);
  const unshown = signingIn !== null && !signingIn.shown ? signingIn.request : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a sheet the system never presented reports nothing, so a timer gives up on it
  useEffect(() => {
    if (unshown === null) return;
    const timer = setTimeout(() => setSigningIn(null), ADDED_SIGN_IN_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [unshown]);
  return {
    added: (name: string, environmentIds: ReadonlyArray<EnvironmentId>) => {
      if (environmentIds.length === 1) {
        setAdded({ name, environmentId: environmentIds[0]! });
        return;
      }
      // Read now: a save can finish long after the render it started in.
      if (!navigation.isFocused()) return;
      openServer(
        name,
        environmentIds.some((id) => !shown.some(({ environmentId }) => environmentId === id)),
      );
    },
    start: (environmentId: EnvironmentId, target: McpSignInTarget) =>
      setSigningIn((current) => ({
        environmentId,
        target,
        request: (current?.request ?? 0) + 1,
        shown: false,
      })),
    sheet:
      signingIn === null || formOpen ? null : (
        <McpSignInSheet
          // Its page and pasted address belong to one environment's sign-in.
          key={signingIn.request}
          environmentId={signingIn.environmentId}
          target={signingIn.target}
          onShown={() => setSigningIn((current) => current && { ...current, shown: true })}
          onClose={() => setSigningIn(null)}
        />
      ),
  };
}
