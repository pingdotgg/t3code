import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useMessages, useGT } from "gt-react-native";
import {
  type ClaudeAccountDraft,
  planClaudeAccount,
} from "@t3tools/client-runtime/provider-instance-settings";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ProviderInstanceMutation } from "@t3tools/contracts/providerInstance";
import { useRef, useState } from "react";
import { Keyboard } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "./settings-environment-filter";

function useProviderInstanceMutation(environment: SettingsTarget) {
  const m = useMessages();
  const gt = useGT();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(providerInstanceMutation: ProviderInstanceMutation) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await mutate({
      environmentId: environment.environmentId,
      input: { patch: {}, providerInstanceMutation },
    });
    pendingRef.current = false;
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`Could not save the ${{ provider: "Claude" }} account.`,
      );
    }
    return false;
  }
  return { run, pending, error, setError };
}

export function AddClaudeAccount({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const [adding, setAdding] = useState(false);
  return (
    <>
      <ListActionRow
        icon="plus"
        label={gt`Add ${{ provider: "Claude" }} account`}
        description={gt`Use a ${{ provider: "Claude" }} config folder that is already signed in on this server.`}
        onPress={() => setAdding(true)}
      />
      {adding ? (
        <ClaudeAccountSheet environment={environment} onClose={() => setAdding(false)} />
      ) : null}
    </>
  );
}

function ClaudeAccountSheet({
  environment,
  onClose,
}: {
  readonly environment: SettingsTarget;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const [draft, setDraft] = useState<ClaudeAccountDraft>({ name: "", configDir: "" });
  const { run, pending, error, setError } = useProviderInstanceMutation(environment);
  const change = (patch: Partial<ClaudeAccountDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setError(null);
  };
  function save() {
    Keyboard.dismiss();
    const plan = planClaudeAccount(
      {
        providerInstances: environment.serverConfig.settings.providerInstances,
        policy: environment.serverConfig.managedPolicy,
        draft,
      },
      m,
    );
    if ("error" in plan) {
      setError(plan.error);
      return;
    }
    void run(plan.mutation).then((saved) => {
      if (saved) onClose();
    });
  }
  return (
    <Sheet
      title={gt`Add ${{ provider: "Claude" }} account`}
      dismissDisabled={pending}
      confirm={{ label: gt`Add`, loading: pending, onPress: save }}
      onClose={onClose}
    >
      <SheetFormScrollView>
        <ListSection
          separated
          problem={error ?? undefined}
          footer={gt`Point at a ${{ variable: "CLAUDE_CONFIG_DIR" }} folder on ${{ environment: environment.label }} where ${{ product: "Claude Code" }} is already signed in. Sign in there with the ${{ cli: "Claude CLI" }} first.`}
        >
          <ListInputRow
            label={gt`Name`}
            accessibilityLabel={gt`Account name`}
            placeholder={gt`Name, e.g. Work`}
            value={draft.name}
            keyboard="verbatim"
            disabled={pending}
            onChangeText={(name) => change({ name })}
          />
          <ListInputRow
            label={gt`Config folder`}
            accessibilityLabel={gt`${{ provider: "Claude" }} config folder`}
            placeholder="~/.claude-work"
            value={draft.configDir}
            keyboard="verbatim"
            disabled={pending}
            onChangeText={(configDir) => change({ configDir })}
          />
        </ListSection>
      </SheetFormScrollView>
    </Sheet>
  );
}
