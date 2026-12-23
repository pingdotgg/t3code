import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type ClaudeAccountDraft,
  planClaudeAccount,
} from "@t3tools/client-runtime/provider-instance-settings";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceMutation } from "@t3tools/contracts/providerInstance";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { ChoiceRow, FieldRow, SettingsPage } from "./controls.tsx";

function useProviderInstanceMutation(environmentId: EnvironmentId) {
  const m = useMessages();
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(providerInstanceMutation: ProviderInstanceMutation) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.mutateProviderInstance,
      { environmentId, input: { patch: {}, providerInstanceMutation } },
      { reportFailure: false, reportDefect: false },
    );
    pendingRef.current = false;
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : m(msg`Could not save the ${{ provider: "Claude" }} account.`),
      );
    }
    return false;
  }
  return { run, pending, error, setError };
}

/** Adds one to an environment, which the sheet asks for when there are several. */
export function AddClaudeAccount(props: { readonly environmentIds: ReadonlyArray<EnvironmentId> }) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  // apps/mobile's ListActionRow: an icon and label with a description under it.
  return (
    <Pressable
      onPress={() => navigation.push("ClaudeAccount", { environmentIds: props.environmentIds })}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 14,
        minHeight: 56,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      <Icon name="plus" size={22} color={theme.icon} />
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={17} color={theme.foreground} numberOfLines={0}>
          {m(msg`Add ${{ provider: "Claude" }} account`)}
        </Text>
        <Text fontSize={14} color={theme.muted} numberOfLines={0}>
          {m(
            msg`Use a ${{ provider: "Claude" }} config folder that is already signed in on this server.`,
          )}
        </Text>
      </View>
    </Pressable>
  );
}

/** apps/mobile's ClaudeAccountSheet: adds a second account from a signed-in config folder. */
export function ClaudeAccountScreen() {
  const { environmentIds } = useRoute().params as SettingsRoutes["ClaudeAccount"];
  const [environmentId, setEnvironmentId] = useState(environmentIds[0]!);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const presentation = presentations.get(environmentId);
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const [draft, setDraft] = useState<ClaudeAccountDraft>({ name: "", configDir: "" });
  const { run, pending, error, setError } = useProviderInstanceMutation(environmentId);
  const change = (patch: Partial<ClaudeAccountDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setError(null);
  };
  const save = () => {
    dismissKeyboard();
    const config = presentation?.serverConfig;
    if (!config) {
      setError(m(msg("The environment is not connected. Reconnect it and try again.")));
      return;
    }
    const plan = planClaudeAccount(
      {
        providerInstances: config.settings.providerInstances,
        policy: config.managedPolicy,
        draft,
      },
      m,
    );
    if ("error" in plan) {
      setError(plan.error);
      return;
    }
    void run(plan.mutation).then((saved) => {
      if (saved && navigation.isFocused()) navigation.goBack();
    });
  };
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg`Add ${{ provider: "Claude" }} account`) }}
        confirm={{
          label: m(msg("Add")),
          busyLabel: pending ? m(msg("Saving…")) : undefined,
          onPress: save,
        }}
      />
      <SettingsPage lazy>
        {environmentIds.length > 1 ? (
          <GroupedSection
            key="environment"
            separated
            title={m(msg({ context: "filter menu heading" })`Environment`)}
          >
            {environmentIds.map((id) => (
              <ChoiceRow
                key={id}
                title={presentations.get(id)?.entry.target.label ?? id}
                selected={id === environmentId}
                disabled={pending}
                onPress={() => {
                  setEnvironmentId(id);
                  setError(null);
                }}
              />
            ))}
          </GroupedSection>
        ) : null}
        <GroupedSection
          key="account"
          separated
          problem={error ?? undefined}
          footer={m(
            msg`Point at a ${{ variable: "CLAUDE_CONFIG_DIR" }} folder on ${{ environment: presentation?.entry.target.label ?? "" }} where ${{ product: "Claude Code" }} is already signed in. Sign in there with the ${{ cli: "Claude CLI" }} first.`,
          )}
        >
          <FieldRow
            label={m(msg("Name"))}
            placeholder={m(msg("Name, e.g. Work"))}
            defaultValue={draft.name}
            verbatim
            disabled={pending}
            onChange={(name) => change({ name })}
          />
          <FieldRow
            label={m(msg("Config folder"))}
            placeholder="~/.claude-work"
            defaultValue={draft.configDir}
            verbatim
            disabled={pending}
            onChange={(configDir) => change({ configDir })}
          />
        </GroupedSection>
      </SettingsPage>
    </View>
  );
}
