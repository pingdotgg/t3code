import { useAtomValue } from "@effect/atom-react";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { composerUsageRemaining } from "@t3tools/shared/usageLimits";

import { useClientSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { barColor, LimitBarFill } from "../usage/UsageLimits";
import { resolveThreadDetailsVisibility } from "./threadDetailsItems";

export function ComposerUsageMeter({
  environmentId,
  instanceId,
  model,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
}) {
  const enabled = useClientSettings(
    (settings) => resolveThreadDetailsVisibility(settings).usage,
  );
  const config = serverEnvironment.configValueAtom(environmentId);
  const remaining = useAtomValue(config, (value) =>
    composerUsageRemaining(
      value?.providers.find((provider) => provider.instanceId === instanceId),
      model,
    ),
  );
  const color = useAtomValue(config, (value) => {
    const provider = value?.providers.find((provider) => provider.instanceId === instanceId);
    return provider
      ? (normalizeProviderAccentColor(provider.accentColor) ?? barColor(provider.driver))
      : null;
  });
  if (!enabled || remaining === null || color === null) return null;
  return (
    <span
      aria-hidden="true"
      data-composer-usage-meter
      className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 overflow-hidden rounded-full bg-muted opacity-40"
    >
      <LimitBarFill remaining={remaining} color={color} className="h-full" />
    </span>
  );
}
