import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useMessages, useGT } from "gt-react-native";
import {
  type ClaudeAccountDraft,
  planClaudeAccount,
} from "@t3tools/client-runtime/provider-instance-settings";
import {
  claudeEnvironmentProblem,
  type ProvidersEnvironment,
} from "@t3tools/client-runtime/providers-matrix";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProviderInstanceMutation } from "@t3tools/contracts";
import { useRef, useState } from "react";
import { Keyboard } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

function useProviderInstanceMutation() {
  const m = useMessages();
  const gt = useGT();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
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
    const result = await mutate({
      environmentId,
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
          : gt("Could not save the {provider} account.", { provider: "Claude" }),
      );
    }
    return false;
  }
  return { run, pending, error, setError };
}

/** The list's last row, which opens `ClaudeAccountSheet`. */
export function AddClaudeAccountRow({ onPress }: { readonly onPress: () => void }) {
  const gt = useGT();
  return (
    <ListActionRow
      icon="plus"
      label={gt("Add {provider} account", { provider: "Claude" })}
      description={gt("Use a {provider} config folder that is already signed in on this server.", {
        provider: "Claude",
      })}
      onPress={onPress}
    />
  );
}

/** Adds an account to one of `environments`, which it asks for when there are several. */
export function ClaudeAccountSheet({
  environments,
  onClose,
}: {
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const [draft, setDraft] = useState<ClaudeAccountDraft>({ name: "", configDir: "" });
  const [environmentId, setEnvironmentId] = useState(environments[0]?.environmentId);
  // One that goes away while the sheet is open leaves none selected, never another one.
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const gone = environment === undefined ? m(claudeEnvironmentProblem(environments)) : undefined;
  const { run, pending, error, setError } = useProviderInstanceMutation();
  const change = (patch: Partial<ClaudeAccountDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setError(null);
  };
  function save() {
    Keyboard.dismiss();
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
      if (saved) onClose();
    });
  }
  return (
    <Sheet
      title={gt("Add {provider} account", { provider: "Claude" })}
      dismissDisabled={pending}
      confirm={{ label: gt("Add"), loading: pending, onPress: save }}
      onClose={onClose}
    >
      <SheetFormScrollView>
        {environments.length > 1 || (environments.length === 1 && gone !== undefined) ? (
          <ListSection
            separated
            title={gt("Environment", { $context: "filter menu heading" })}
            problem={gone}
          >
            {environments.map((entry) => (
              <ListChoiceRow
                key={entry.environmentId}
                label={entry.label}
                selected={entry.environmentId === environmentId}
                disabled={pending}
                onPress={() => {
                  setEnvironmentId(entry.environmentId);
                  setError(null);
                }}
              />
            ))}
          </ListSection>
        ) : null}
        <ListSection
          separated
          problem={error ?? (environments.length === 0 ? gone : undefined)}
          footer={
            environment === undefined
              ? undefined
              : gt(
                  "Point at a {variable} folder on {environment} where {product} is already signed in. Sign in there with the {cli} first.",
                  {
                    variable: "CLAUDE_CONFIG_DIR",
                    environment: environment.label,
                    product: "Claude Code",
                    cli: "Claude CLI",
                  },
                )
          }
        >
          <ListInputRow
            label={gt("Name")}
            accessibilityLabel={gt("Account name")}
            placeholder={gt("Name, e.g. Work")}
            value={draft.name}
            keyboard="verbatim"
            disabled={pending}
            onChangeText={(name) => change({ name })}
          />
          <ListInputRow
            label={gt("Config folder")}
            accessibilityLabel={gt("{provider} config folder", { provider: "Claude" })}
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
