/* oxlint-disable t3code/no-untranslated-copy -- fork-only mobile inline Install row stays English outside upstream catalogs (FORK.md) */
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  PROVIDER_DISPLAY_NAMES,
  type ServerProvider,
} from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { useWindowDimensions, View } from "react-native";

import { ProviderIcon } from "../components/ProviderIcon";
import { AppActivityIndicator } from "../components/ui/AppActivityIndicator";
import { AppText as Text } from "../components/ui/AppText";
import { ControlPill } from "../components/ui/ControlPill";
import type { SettingsTarget } from "../features/settings/settings-environment-filter";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { readEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { providerInstallSummary } from "./providerInstall";

const COMMAND_OPTIONS = { reportFailure: false, reportDefect: false } as const;

/** Inline Install / progress / Cancel row for an uninstalled provider on Settings → Providers. */
export function ProviderInstallRow({
  environment,
  provider,
  divider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly divider: boolean;
}) {
  const messages = useMessages();
  const environmentId = environment.environmentId;
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const query = useEnvironmentQuery(serverEnvironment.providerInstallState(target));
  const start = useAtomCommand(serverEnvironment.startProviderInstall, COMMAND_OPTIONS);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderInstall, COMMAND_OPTIONS);
  const stacked = useWindowDimensions().fontScale >= 1.5;
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const installation = query.data;
  const summary = providerInstallSummary(installation);
  const providerName = PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver;
  const name = provider.displayName ?? providerName;
  const statusLine =
    name === providerName || provider.driver === "acpRegistry"
      ? summary.status
      : `${providerName} · ${summary.status}`;

  async function run(command: () => Promise<AtomCommandResult<unknown, unknown>>) {
    if (pendingRef.current) return;
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await command();
    pendingRef.current = false;
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, messages) ?? failure.message)
          : "Could not install provider.",
      );
    }
  }

  const trailing = pending ? (
    <View className="h-11 w-11 items-center justify-center">
      <AppActivityIndicator colorClassName="accent-icon" />
    </View>
  ) : summary.action === "cancel" && installation?.operationId ? (
    <ControlPill
      variant="pill"
      label="Cancel"
      accessibilityLabel={`Cancel ${name} installation`}
      onPress={() => {
        const operationId = installation.operationId;
        if (operationId) {
          void run(() => cancel({ environmentId, input: { instanceId, operationId } }));
        }
      }}
    />
  ) : summary.action === "install" || summary.action === "retry" ? (
    <ControlPill
      variant="primary"
      label={summary.action === "retry" ? "Retry" : "Install"}
      accessibilityLabel={`Install ${name}`}
      disabled={query.error !== null}
      onPress={() => {
        void run(() => start(target));
      }}
    />
  ) : null;

  return (
    <View className={divider ? "border-t border-border-subtle" : undefined}>
      <View
        className={
          stacked
            ? "min-h-16 items-start gap-3 px-4 py-3"
            : "min-h-16 flex-row items-center gap-3 px-4 py-3"
        }
      >
        <View className="min-w-0 shrink grow flex-row items-center gap-3">
          <ProviderIcon provider={provider.driver} iconUrl={provider.iconUrl} size={22} />
          <View className="min-w-0 shrink grow gap-0.5">
            <Text textRole="body" className="text-foreground" numberOfLines={1}>
              {name}
            </Text>
            <Text
              accessibilityLiveRegion="polite"
              textRole="footnote"
              className="text-foreground-muted tabular-nums"
            >
              {statusLine}
            </Text>
          </View>
        </View>
        {trailing}
      </View>
      {error || query.error ? (
        <View className="px-4 pb-3">
          <Text accessibilityRole="alert" className="text-danger-foreground">
            {error ?? query.error}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
