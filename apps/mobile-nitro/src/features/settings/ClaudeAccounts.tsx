import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type ClaudeAccountDraft,
  planClaudeAccount,
} from "@t3tools/client-runtime/provider-instance-settings";
import {
  claudeAccountEnvironments,
  claudeEnvironmentProblem,
} from "@t3tools/client-runtime/providers-matrix";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceMutation } from "@t3tools/contracts/providerInstance";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { ChoiceRow, FieldRow, SettingsPage } from "./controls.tsx";
import { useProviderAccounts } from "./providers.ts";

function useProviderInstanceMutation() {
  const m = useMessages();
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(
    environmentId: EnvironmentId,
    providerInstanceMutation: ProviderInstanceMutation,
  ) {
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

/** The list's last row, which opens `ClaudeAccountScreen`. */
export function AddClaudeAccount() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  // apps/mobile's ListActionRow: an icon and label with a description under it.
  return (
    <Pressable
      onPress={() => navigation.push("ClaudeAccount")}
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
  const { online, projectSelected } = useProviderAccounts();
  const environments = claudeAccountEnvironments(online, projectSelected);
  const [environmentId, setEnvironmentId] = useState(environments[0]?.environmentId);
  // One that goes away while the sheet is open leaves none selected, never another one.
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const m = useMessages();
  const gone = environment === undefined ? m(claudeEnvironmentProblem(environments)) : undefined;
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const [draft, setDraft] = useState<ClaudeAccountDraft>({ name: "", configDir: "" });
  const { run, pending, error, setError } = useProviderInstanceMutation();
  const change = (patch: Partial<ClaudeAccountDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setError(null);
  };
  const save = () => {
    dismissKeyboard();
    if (!environment?.config) return;
    const plan = planClaudeAccount(
      {
        providerInstances: environment.config.settings.providerInstances,
        policy: environment.config.managedPolicy,
        draft,
      },
      m,
    );
    if ("error" in plan) {
      setError(plan.error);
      return;
    }
    void run(environment.environmentId, plan.mutation).then((saved) => {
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
        {environments.length > 1 || (environments.length === 1 && gone !== undefined) ? (
          <GroupedSection
            key="environment"
            separated
            title={m(msg({ context: "filter menu heading" })`Environment`)}
            problem={gone}
          >
            {environments.map((entry) => (
              <ChoiceRow
                key={entry.environmentId}
                title={entry.label}
                selected={entry.environmentId === environmentId}
                disabled={pending}
                onPress={() => {
                  setEnvironmentId(entry.environmentId);
                  setError(null);
                }}
              />
            ))}
          </GroupedSection>
        ) : null}
        <GroupedSection
          key="account"
          separated
          problem={error ?? (environments.length === 0 ? gone : undefined)}
          {...(environment === undefined
            ? {}
            : {
                footer: m(
                  msg`Point at a ${{ variable: "CLAUDE_CONFIG_DIR" }} folder on ${{ environment: environment.label }} where ${{ product: "Claude Code" }} is already signed in. Sign in there with the ${{ cli: "Claude CLI" }} first.`,
                ),
              })}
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
