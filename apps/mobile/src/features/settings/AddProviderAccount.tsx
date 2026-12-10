import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  ACCOUNT_DRIVERS,
  accountDisplayName,
  canAddAccount,
  newAccountInstance,
} from "@t3tools/client-runtime/provider-accounts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { TextInput, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { m } from "../../i18n/messages";
import { uuidv4 } from "../../lib/uuid";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "./settings-environment-filter";

/** Whether this environment can add a Claude, ChatGPT, or Antigravity account in the app. */
export const canAddProviderAccounts = (environment: SettingsTarget) =>
  ACCOUNT_DRIVERS.some((account) => canAddAccount(environment.serverConfig, account.driver));

/** Adds another account, which then signs in from its own row like any provider. */
export function AddProviderAccount({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const accounts = ACCOUNT_DRIVERS.filter((account) =>
    canAddAccount(environment.serverConfig, account.driver),
  );
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const [adding, setAdding] = useState(false);
  const [driver, setDriver] = useState<string>(accounts[0]?.driver ?? "");
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const account = accounts.find((candidate) => candidate.driver === driver) ?? accounts[0];
  if (account === undefined) return null;

  function close() {
    setAdding(false);
    setName("");
    setError(null);
  }
  async function add() {
    if (pending || account === undefined) return;
    if (name.trim().length === 0) {
      setError(gt`Enter a name for this account.`);
      return;
    }
    setPending(true);
    setError(null);
    const result = await mutate({
      environmentId: environment.environmentId,
      input: {
        patch: {},
        providerInstanceMutation: {
          operation: "create",
          ...newAccountInstance({ driver: account.driver, name, uniqueId: uuidv4() }),
        },
      },
    });
    setPending(false);
    if (result._tag === "Success") return close();
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(
      failure instanceof Error
        ? (errorDisplayMessage(failure, m) ?? failure.message)
        : gt`Could not add the account.`,
    );
  }

  if (!adding) {
    return (
      <View className="border-t border-border-subtle">
        <ListActionRow
          icon="person.badge.plus"
          label={gt`Add account`}
          description={accounts.map((entry) => entry.name).join(" · ")}
          onPress={() => setAdding(true)}
        />
      </View>
    );
  }
  return (
    <View className="gap-3 border-t border-border-subtle px-4 py-3">
      {accounts.length > 1 ? (
        <SegmentedControl
          options={accounts.map((entry) => ({ value: entry.driver, label: entry.name }))}
          selected={account.driver}
          onSelect={setDriver}
          size="compact"
        />
      ) : null}
      <TextInput
        accessibilityLabel={gt`Account name`}
        className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
        placeholderTextColorClassName="accent-foreground-muted"
        placeholder={gt`Name, e.g. Work`}
        autoFocus
        autoCorrect={false}
        editable={!pending}
        returnKeyType="done"
        value={name}
        onChangeText={setName}
        onSubmitEditing={() => void add()}
      />
      <Text textRole="footnote" className="text-foreground-muted">
        {gt`Adds ${{ account: accountDisplayName(account.name, name.trim() || "…") }}. Sign in to it from its row once it appears.`}
      </Text>
      {error ? (
        <Text accessibilityRole="alert" className="text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <View className="flex-row justify-end gap-2">
        <ControlPill variant="pill" label={gt`Cancel`} disabled={pending} onPress={close} />
        <ControlPill
          variant="primary"
          label={gt`Add`}
          disabled={pending}
          onPress={() => void add()}
        />
      </View>
    </View>
  );
}
