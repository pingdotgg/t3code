import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  ACCOUNT_DRIVERS,
  accountDisplayName,
  canAddAccount,
  newAccountInstance,
} from "@t3tools/client-runtime/provider-accounts";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { AccountField } from "./ClaudeAccounts.tsx";
import { ActionRow, ChoiceRow } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";

/** Whether this environment can add a Claude, ChatGPT, or Antigravity account in the app. */
export const canAddProviderAccounts = (environment: SettingsTarget) =>
  ACCOUNT_DRIVERS.some((account) => canAddAccount(environment.serverConfig, account.driver));

/** apps/mobile's AddProviderAccount: the new account then signs in from its own row. */
export function AddProviderAccount(props: { readonly environment: SettingsTarget }) {
  const { environment } = props;
  const m = useMessages();
  const theme = useTheme();
  const accounts = ACCOUNT_DRIVERS.filter((account) =>
    canAddAccount(environment.serverConfig, account.driver),
  );
  const [adding, setAdding] = useState(false);
  const [driver, setDriver] = useState<string>(accounts[0]?.driver ?? "");
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const account = accounts.find((candidate) => candidate.driver === driver) ?? accounts[0];
  if (account === undefined) return null;

  const close = () => {
    setAdding(false);
    setName("");
    setError(null);
  };
  const add = async () => {
    if (pending) return;
    if (name.trim().length === 0) {
      setError(m(msg("Enter a name for this account.")));
      return;
    }
    setPending(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.mutateProviderInstance,
      {
        environmentId: environment.environmentId,
        input: {
          patch: {},
          providerInstanceMutation: {
            operation: "create",
            ...newAccountInstance({ driver: account.driver, name, uniqueId: randomUUID() }),
          },
        },
      },
      { reportFailure: false, reportDefect: false },
    );
    setPending(false);
    if (result._tag === "Success") return close();
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(
      failure instanceof Error
        ? (errorDisplayMessage(failure, m) ?? failure.message)
        : m(msg("Could not add the account.")),
    );
  };

  if (!adding) {
    return (
      <ActionRow
        icon="person.badge.plus"
        title={m(msg("Add account"))}
        onPress={() => setAdding(true)}
      />
    );
  }
  return (
    <View>
      {accounts.length > 1
        ? accounts.map((entry) => (
            <ChoiceRow
              key={entry.driver}
              title={entry.name}
              selected={entry.driver === account.driver}
              disabled={pending}
              onPress={() => setDriver(entry.driver)}
            />
          ))
        : null}
      <View
        layout={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}
      >
        <AccountField
          placeholder={m(msg("Name, e.g. Work"))}
          defaultValue=""
          editable={!pending}
          onChange={setName}
        />
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {m(
            msg`Adds ${{ account: accountDisplayName(account.name, name.trim() || "…") }}. Sign in to it from its row once it appears.`,
          )}
        </Text>
        {error !== null ? (
          <Text fontSize={15} color={theme.danger} numberOfLines={0}>
            {error}
          </Text>
        ) : null}
        <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
          <Button label={m(msg("Cancel"))} compact disabled={pending} onPress={close} />
          <Button
            label={m(msg("Add"))}
            tone="primary"
            compact
            disabled={pending}
            onPress={() => void add()}
          />
        </View>
      </View>
    </View>
  );
}
