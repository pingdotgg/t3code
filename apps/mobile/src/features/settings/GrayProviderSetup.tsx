import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  buildGrayAgentProviderMutation,
  defaultGrayAgentDisplayName,
  defaultGrayAgentHomePath,
  GRAY_AGENT_DRIVERS,
  grayAgentDriverLabel,
  type GrayAgentDriver,
  type GrayConnectionMode,
} from "@t3tools/client-runtime/gray-provider-setup";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isManagedDriverAllowed, ProviderDriverKind } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { TextInput, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "./settings-environment-filter";

export function AddGrayProvider({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const [adding, setAdding] = useState(false);
  const allowedDrivers = GRAY_AGENT_DRIVERS.filter((candidate) =>
    isManagedDriverAllowed(
      environment.serverConfig.managedPolicy,
      ProviderDriverKind.make(candidate),
    ),
  );
  if (allowedDrivers.length === 0) return null;
  return (
    <View className="border-t border-border-subtle">
      {adding ? (
        <GrayProviderForm
          environment={environment}
          allowedDrivers={allowedDrivers}
          onDone={() => setAdding(false)}
        />
      ) : (
        <ListActionRow
          icon="plus"
          label={gt`Set up with ${{ provider: "Gray" }}`}
          description={gt`Route ${{ claude: "Claude" }}, ${{ codex: "Codex" }}, or ${{ opencode: "OpenCode" }} through ${{ cloud: "Gray Cloud" }} or ${{ client: "Gray Client" }}.`}
          onPress={() => setAdding(true)}
        />
      )}
    </View>
  );
}

function GrayProviderForm({
  environment,
  allowedDrivers,
  onDone,
}: {
  readonly environment: SettingsTarget;
  readonly allowedDrivers: ReadonlyArray<GrayAgentDriver>;
  readonly onDone: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const pendingRef = useRef(false);
  const [driver, setDriver] = useState<GrayAgentDriver>(allowedDrivers[0]!);
  const [mode, setMode] = useState<GrayConnectionMode>("cloud");
  const [apiKey, setApiKey] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    if (pendingRef.current) return;
    const plan = buildGrayAgentProviderMutation(
      {
        providerInstances: environment.serverConfig.settings.providerInstances,
        policy: environment.serverConfig.managedPolicy,
        draft: {
          driver,
          mode,
          apiKey,
          displayName,
          homePath: defaultGrayAgentHomePath(driver, mode),
        },
      },
      m,
    );
    if ("error" in plan) {
      setError(plan.error);
      return;
    }
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await mutate({
      environmentId: environment.environmentId,
      input: { patch: {}, providerInstanceMutation: plan.mutation },
    });
    pendingRef.current = false;
    setPending(false);
    if (result._tag === "Success") {
      onDone();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`Could not save the ${{ provider: "Gray" }} provider.`,
      );
    }
  }

  return (
    <View className="gap-2.5 px-4 py-3">
      <Text textRole="footnote" className="text-foreground-muted">
        {gt`Create an isolated agent instance on ${{ environment: environment.label }} routed through ${{ provider: "Gray" }}.`}
      </Text>
      <View className="flex-row flex-wrap gap-2">
        {allowedDrivers.map((candidate) => (
          <ControlPill
            key={candidate}
            variant={driver === candidate ? "primary" : "pill"}
            label={grayAgentDriverLabel(candidate)}
            disabled={pending}
            onPress={() => {
              setDriver(candidate);
              setError(null);
            }}
          />
        ))}
      </View>
      <View className="flex-row flex-wrap gap-2">
        {(
          [
            { id: "cloud", label: gt`${{ provider: "Gray" }} Cloud` },
            { id: "client", label: gt`${{ provider: "Gray Client" }} (local)` },
            { id: "existing", label: gt`Existing CLI setup` },
          ] as const
        ).map((option) => (
          <ControlPill
            key={option.id}
            variant={mode === option.id ? "primary" : "pill"}
            label={option.label}
            disabled={pending}
            onPress={() => {
              setMode(option.id);
              setError(null);
            }}
          />
        ))}
      </View>
      {mode !== "existing" ? (
        <TextInput
          accessibilityLabel={
            mode === "client" ? gt`Local API token` : gt`${{ provider: "Gray" }} API key`
          }
          className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
          placeholderTextColorClassName="accent-foreground-muted"
          placeholder={
            mode === "client" ? gt`Local API token` : gt`${{ provider: "Gray" }} API key`
          }
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          editable={!pending}
          value={apiKey}
          onChangeText={(value) => {
            setApiKey(value);
            setError(null);
          }}
        />
      ) : null}
      <TextInput
        accessibilityLabel={gt`Name (optional)`}
        className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
        placeholderTextColorClassName="accent-foreground-muted"
        placeholder={defaultGrayAgentDisplayName(driver, mode)}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!pending}
        value={displayName}
        onChangeText={setDisplayName}
      />
      {error ? (
        <Text accessibilityRole="alert" className="text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <View className="flex-row justify-end gap-2">
        <ControlPill variant="pill" label={gt`Cancel`} disabled={pending} onPress={onDone} />
        <ControlPill
          variant="primary"
          label={gt`Add`}
          disabled={pending}
          onPress={() => void save()}
        />
      </View>
    </View>
  );
}
