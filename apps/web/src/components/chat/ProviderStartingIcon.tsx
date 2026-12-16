import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import {
  brandProviderInstanceEntries,
  deriveProviderInstanceEntries,
  resolveProviderInstanceInitials,
  shouldShowInstanceBadge,
} from "~/providerInstances";
import { serverEnvironment } from "~/state/server";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

interface ProviderStartingPresentation {
  readonly displayName: string;
  readonly acpRegistryAgentId: string | undefined;
  readonly acpRegistryIconUrl: string | undefined;
  readonly accentColor: string | undefined;
  readonly showBadge: boolean;
  readonly badgeText: string | undefined;
}

// Keyed per instance so provider status pushes don't rerender the live row.
const providerStartingPresentationAtom = Atom.family((key: string) =>
  Atom.make((get): ProviderStartingPresentation | null => {
    const [environmentId, instanceId] = key.split("\u0000") as [string, string];
    const config = get(serverEnvironment.configValueAtom(environmentId as EnvironmentId));
    if (!config) return null;
    const entries = brandProviderInstanceEntries(
      deriveProviderInstanceEntries(config.providers),
      config.settings,
    );
    const entry = entries.find((candidate) => candidate.instanceId === instanceId);
    if (!entry) return null;
    const showBadge = shouldShowInstanceBadge(entry, entries);
    const next = {
      displayName: entry.displayName,
      acpRegistryAgentId: entry.acpRegistryAgentId,
      acpRegistryIconUrl: entry.acpRegistryIconUrl,
      accentColor: entry.accentColor,
      showBadge,
      badgeText: showBadge ? resolveProviderInstanceInitials(entry, entries) : undefined,
    };
    const previous = Option.getOrNull(get.self<ProviderStartingPresentation | null>());
    return previous &&
      previous.displayName === next.displayName &&
      previous.acpRegistryAgentId === next.acpRegistryAgentId &&
      previous.acpRegistryIconUrl === next.acpRegistryIconUrl &&
      previous.accentColor === next.accentColor &&
      previous.showBadge === next.showBadge &&
      previous.badgeText === next.badgeText
      ? previous
      : next;
  }).pipe(Atom.withLabel("provider-starting-presentation")),
);

/** The logo of the provider a run is waiting on, shown in place of the thinking icon. */
export function ProviderStartingIcon(props: {
  readonly environmentId: EnvironmentId | null;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
}) {
  const presentation = useAtomValue(
    providerStartingPresentationAtom(`${props.environmentId ?? ""}\u0000${props.instanceId}`),
  );
  return (
    <ProviderInstanceIcon
      driverKind={props.driver}
      displayName={presentation?.displayName ?? PROVIDER_DISPLAY_NAMES[props.driver] ?? ""}
      acpRegistryAgentId={presentation?.acpRegistryAgentId}
      acpRegistryIconUrl={presentation?.acpRegistryIconUrl}
      accentColor={presentation?.accentColor}
      showBadge={presentation?.showBadge ?? false}
      badgeText={presentation?.badgeText}
      className="z-auto"
      iconClassName="size-4"
    />
  );
}
