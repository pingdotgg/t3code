import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { m } from "../../i18n/messages";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import type { SettingsTarget } from "./settings-environment-filter";
import { supportsCliProxy, usesCliProxy, withCliProxySwitch } from "./cli-proxy";

export function CliProxySwitchRow({
  provider,
  environment,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
}) {
  const canUpdate = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environment.environmentId),
  );
  const instance = environment.serverConfig.settings.providerInstances[provider.instanceId] ?? {
    driver: provider.driver,
  };
  return canUpdate && supportsCliProxy(instance) ? (
    <CliProxySwitch
      environment={environment}
      instanceId={provider.instanceId}
      instance={instance}
    />
  ) : null;
}

function CliProxySwitch({
  environment,
  instanceId,
  instance,
}: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
}) {
  const gt = useGT();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const enabled = usesCliProxy(instance);
  async function save(next: boolean) {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await mutate({
      environmentId: environment.environmentId,
      input: {
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId,
          instance: withCliProxySwitch(instance, next),
        },
      },
    });
    pendingRef.current = false;
    setPending(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt("Could not update the CLI proxy switch."),
      );
    }
  }
  return (
    <>
      <SettingsSwitchRow
        label={gt("Use CLI proxy")}
        subtitle={gt("Send this instance's model requests through the CLI proxy.")}
        value={enabled}
        disabled={pending}
        onValueChange={(next) => void save(next)}
      />
      {error ? (
        <Text accessibilityRole="alert" className="px-4 pb-3 text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </>
  );
}
