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
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isManagedDriverAllowed, ProviderDriverKind } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { promptSecret } from "../../ui/uikit.ts";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";

export function AddGrayProvider(props: { readonly environment: SettingsTarget }) {
  const m = useMessages();
  const theme = useTheme();
  const [adding, setAdding] = useState(false);
  const allowedDrivers = GRAY_AGENT_DRIVERS.filter((candidate) =>
    isManagedDriverAllowed(
      props.environment.serverConfig.managedPolicy,
      ProviderDriverKind.make(candidate),
    ),
  );
  if (allowedDrivers.length === 0) return null;
  if (adding) {
    return (
      <GrayProviderForm
        environment={props.environment}
        allowedDrivers={allowedDrivers}
        onDone={() => setAdding(false)}
      />
    );
  }
  return (
    <Pressable
      onPress={() => setAdding(true)}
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
          {m(msg`Set up with ${{ provider: "Gray" }}`)}
        </Text>
        <Text fontSize={14} color={theme.muted} numberOfLines={0}>
          {m(
            msg`Route ${{ claude: "Claude" }}, ${{ codex: "Codex" }}, or ${{ opencode: "OpenCode" }} through ${{ cloud: "Gray Cloud" }} or ${{ client: "Gray Client" }}.`,
          )}
        </Text>
      </View>
    </Pressable>
  );
}

function GrayProviderForm(props: {
  readonly environment: SettingsTarget;
  readonly allowedDrivers: ReadonlyArray<GrayAgentDriver>;
  readonly onDone: () => void;
}) {
  const { environment, allowedDrivers, onDone } = props;
  const m = useMessages();
  const theme = useTheme();
  const pendingRef = useRef(false);
  const [driver, setDriver] = useState<GrayAgentDriver>(allowedDrivers[0]!);
  const [mode, setMode] = useState<GrayConnectionMode>("cloud");
  const [apiKey, setApiKey] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const keyLabel =
    mode === "client" ? m(msg("Local API token")) : m(msg`${{ provider: "Gray" }} API key`);

  const save = async () => {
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
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.mutateProviderInstance,
      {
        environmentId: environment.environmentId,
        input: { patch: {}, providerInstanceMutation: plan.mutation },
      },
      { reportFailure: false, reportDefect: false },
    );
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
          : m(msg`Could not save the ${{ provider: "Gray" }} provider.`),
      );
    }
  };

  return (
    <View
      layout={{ gap: 10, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}
    >
      <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
        {m(
          msg`Create an isolated agent instance on ${{ environment: environment.label }} routed through ${{ provider: "Gray" }}.`,
        )}
      </Text>
      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {allowedDrivers.map((candidate) => (
          <Button
            key={candidate}
            label={grayAgentDriverLabel(candidate)}
            tone={driver === candidate ? "primary" : "secondary"}
            compact
            disabled={pending}
            onPress={() => {
              setDriver(candidate);
              setError(null);
            }}
          />
        ))}
      </View>
      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {(
          [
            { id: "cloud", label: m(msg`${{ provider: "Gray" }} Cloud`) },
            { id: "client", label: m(msg`${{ provider: "Gray Client" }} (local)`) },
            { id: "existing", label: m(msg("Existing CLI setup")) },
          ] as const
        ).map((option) => (
          <Button
            key={option.id}
            label={option.label}
            tone={mode === option.id ? "primary" : "secondary"}
            compact
            disabled={pending}
            onPress={() => {
              setMode(option.id);
              setError(null);
            }}
          />
        ))}
      </View>
      {mode !== "existing" ? (
        <Button
          label={
            apiKey.length > 0
              ? m(msg`Change ${{ label: keyLabel }}`)
              : m(msg`Enter ${{ label: keyLabel }}`)
          }
          compact
          disabled={pending}
          onPress={() =>
            void promptSecret({
              title: keyLabel,
              placeholder: keyLabel,
              confirmText: m(msg("Save")),
            }).then((value) => {
              const trimmed = value?.trim();
              if (trimmed) {
                setApiKey(trimmed);
                setError(null);
              }
            })
          }
        />
      ) : null}
      <TextInput
        placeholder={defaultGrayAgentDisplayName(driver, mode)}
        defaultValue={displayName}
        onTextChanged={(change) => setDisplayName(change.text)}
        onBeforeTextChange={(edit) => (pending ? edit.text : edit.proposedText)}
        layout={{ height: 44, paddingLeft: 12, paddingRight: 12, borderWidth: 1 }}
        style={{ cornerRadius: 10, borderColor: theme.borderSubtle }}
      />
      {error !== null ? (
        <Text fontSize={15} color={theme.danger} numberOfLines={0}>
          {error}
        </Text>
      ) : null}
      <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
        <Button label={m(msg("Cancel"))} compact disabled={pending} onPress={onDone} />
        <Button
          label={m(msg("Add"))}
          tone="primary"
          compact
          disabled={pending}
          onPress={() => void save()}
        />
      </View>
    </View>
  );
}
