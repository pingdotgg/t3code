import { useAtomValue } from "@effect/atom-react";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { composerUsageRemaining } from "@t3tools/shared/usageLimits";
import { AsyncResult } from "effect/reactivity";
import { View } from "react-native";

import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { UsageLimitBar, useBarColor } from "../usage/UsageLimitsSection";

export function ComposerUsageMeter({
  environmentId,
  instanceId,
  model,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
}) {
  const enabled = useAtomValue(
    mobilePreferencesAtom,
    (value) => AsyncResult.isSuccess(value) && value.value.composerUsageMeterEnabled === true,
  );
  const config = serverEnvironment.configValueAtom(environmentId);
  const remaining = useAtomValue(config, (value) =>
    composerUsageRemaining(
      value?.providers.find((provider) => provider.instanceId === instanceId),
      model,
    ),
  );
  const driver = useAtomValue(
    config,
    (value) => value?.providers.find((provider) => provider.instanceId === instanceId)?.driver,
  );
  const accent = useAtomValue(
    config,
    (value) => value?.providers.find((provider) => provider.instanceId === instanceId)?.accentColor,
  );
  const providerColor = useBarColor(driver);
  if (!enabled || remaining === null) return null;
  return (
    <View
      pointerEvents="none"
      accessible={false}
      className="absolute bottom-1.5 left-8 right-5 opacity-40"
    >
      <UsageLimitBar
        remaining={remaining}
        color={normalizeProviderAccentColor(accent) ?? providerColor}
        thin
      />
    </View>
  );
}
