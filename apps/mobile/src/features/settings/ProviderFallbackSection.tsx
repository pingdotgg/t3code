import { useAtomValue } from "@effect/atom-react";
import { providerFallbackDeviceKeyAtom } from "@t3tools/client-runtime/providerFallback";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import { useNavigation } from "@react-navigation/native";
import { part, plural, useGT } from "gt-react-native";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { ListRow } from "../../components/ui/ListRow";
import { serverEnvironment } from "../../state/server";
import { SettingsSection } from "./components/SettingsSection";
import { resolveEffectiveProviderFallback } from "./providerFallback.logic";
import { pushSettingsPage } from "./settings-navigation";

function ProviderFallbackEnvironmentRow(props: {
  readonly environment: ProvidersEnvironment;
  readonly showEnvironmentLabel: boolean;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environment, showEnvironmentLabel } = props;
  const settings =
    useAtomValue(serverEnvironment.settingsValueAtom(environment.environmentId)) ??
    environment.config?.settings ??
    null;
  const deviceKey = useAtomValue(providerFallbackDeviceKeyAtom(environment.environmentId));
  const { effectivePolicy, hasDeviceOverride } = resolveEffectiveProviderFallback(
    settings,
    deviceKey,
  );
  const count = effectivePolicy.order.length;
  const statusSummary = !effectivePolicy.enabled
    ? hasDeviceOverride
      ? gt`Off on this device`
      : gt({ context: "provider fallback is turned off" })`Off`
    : count === 0
      ? hasDeviceOverride
        ? gt`This device · No models`
        : gt`No models`
      : hasDeviceOverride
        ? gt`This device · ${plural(
            { count },
            { one: part`${{ count }} model`, other: part`${{ count }} models` },
          )}`
        : gt`${plural(
            { count },
            { one: part`${{ count }} model`, other: part`${{ count }} models` },
          )}`;

  return (
    <ListRow
      icon={showEnvironmentLabel ? undefined : "arrow.left.arrow.right"}
      leading={
        showEnvironmentLabel ? (
          <EnvironmentMachineSymbol
            kind={environment.machine}
            size={22}
            tintColorClassName="accent-icon-muted"
          />
        ) : undefined
      }
      label={showEnvironmentLabel ? environment.label : gt`Provider fallback`}
      description={
        showEnvironmentLabel
          ? statusSummary
          : gt`Switch to the next eligible model on a usage limit or low quota.`
      }
      detail={showEnvironmentLabel ? undefined : statusSummary}
      onPress={() =>
        pushSettingsPage(navigation, "SettingsProviderFallback", {
          environmentId: environment.environmentId,
        })
      }
    />
  );
}

/** Entry into provider fallback routing for the connected environments in scope. */
export function ProviderFallbackSection(props: {
  readonly online: ReadonlyArray<ProvidersEnvironment>;
  readonly hidden: boolean;
}) {
  const gt = useGT();
  if (props.hidden || props.online.length === 0) return null;
  const multiple = props.online.length > 1;
  return (
    <SettingsSection
      title={gt`Provider fallback`}
      separated
      footer={
        multiple ? gt`Switch to the next eligible model on a usage limit or low quota.` : undefined
      }
    >
      {props.online.map((environment) => (
        <ProviderFallbackEnvironmentRow
          key={environment.environmentId}
          environment={environment}
          showEnvironmentLabel={multiple}
        />
      ))}
    </SettingsSection>
  );
}
