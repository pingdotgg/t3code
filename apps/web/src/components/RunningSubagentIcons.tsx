import { useAtomValue } from "@effect/atom-react";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  runningSubagentIcons,
  type RunningSubagentSource,
} from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useEnvironmentProvidersIgnoringCheckedAt } from "../state/environments";
import { environmentThreadShells } from "../state/threads";
import { ProviderInstanceIcon } from "./chat/ProviderInstanceIcon";

export function RunningSubagentIcons(props: {
  readonly threadRef: ScopedThreadRef;
  readonly source: RunningSubagentSource;
}) {
  const agents = useAtomValue(environmentThreadShells.runningSubagentsAtom(props.threadRef));
  const { providers, remaining } = runningSubagentIcons(
    agents,
    useEnvironmentProvidersIgnoringCheckedAt(),
    props.source,
  );
  const sidebar = typeof props.source === "number";
  if (!providers.length) return sidebar ? remaining : null;
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5" dir="ltr">
      {sidebar ? "(" : null}
      {providers.map((provider) => (
        <ProviderInstanceIcon
          key={`${provider.driver}:${provider.iconUrl ?? ""}`}
          driverKind={provider.driver}
          displayName={resolveProviderInstanceDisplayName(provider)}
          acpRegistryAgentId={provider.acpRegistryAgentId}
          acpRegistryIconUrl={provider.iconUrl}
          iconClassName="size-3"
        />
      ))}
      {sidebar ? ")" : null}
      {remaining > 0 ? `+${remaining}` : null}
    </span>
  );
}
