import { useAtomValue } from "@effect/atom-react";
import {
  resolveProviderInstanceInitials,
  shouldShowInstanceBadge,
} from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { T } from "gt-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { normalizeProviderAccentColor, providerInstanceEntriesFor } from "../../providerInstances";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";

const NEIGHBORS_SHOWN = 4;
const SAMPLE_MODEL_WIDTHS = ["w-3/5", "w-2/5", "w-1/2"] as const;

/** The model picker as it will look with the new account in it, among the ones already there. */
export function NewProviderPreview({
  environmentId,
  driver,
  instanceId,
  name,
  brand,
  accentColor,
  agentId,
  iconUrl,
}: {
  readonly environmentId: EnvironmentId;
  readonly driver: ProviderDriverKind;
  readonly instanceId: string;
  readonly name: string;
  readonly brand: string;
  readonly accentColor: string;
  readonly agentId?: string | undefined;
  readonly iconUrl?: string | undefined;
}) {
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const settings = useEnvironmentSettings(environmentId);
  const added = {
    instanceId,
    driverKind: driver,
    displayName: name,
    accentColor: normalizeProviderAccentColor(accentColor),
    acpRegistryAgentId: agentId,
    acpRegistryIconUrl: iconUrl,
    enabled: true,
  };
  const current = providerInstanceEntriesFor(providers, settings, null).filter(
    (entry) => entry.enabled,
  );
  const all = [...current, added];
  // Accounts of the same provider come first: they are what the name and color tell it apart from.
  const neighbors = current
    .toSorted(
      (left, right) => Number(right.driverKind === driver) - Number(left.driverKind === driver),
    )
    .slice(0, NEIGHBORS_SHOWN);
  const icon = (entry: (typeof all)[number]) => (
    <ProviderInstanceIcon
      driverKind={entry.driverKind}
      displayName={entry.displayName}
      accentColor={entry.accentColor}
      acpRegistryAgentId={entry.acpRegistryAgentId}
      acpRegistryIconUrl={entry.acpRegistryIconUrl}
      showBadge={shouldShowInstanceBadge(entry, all)}
      badgeText={resolveProviderInstanceInitials(entry, all)}
      indicatorBackground="var(--popover)"
      iconClassName="text-foreground"
    />
  );
  return (
    <figure aria-hidden className="flex min-w-0 flex-col gap-2">
      <div className="flex min-h-52 flex-1 overflow-hidden rounded-xl border border-border/70 bg-popover shadow-sm">
        <div className="flex w-12 shrink-0 flex-col items-center gap-1 border-e border-border/60 bg-muted/40 py-2">
          <span className="grid size-9 place-items-center rounded-lg bg-foreground/8">
            {icon(added)}
          </span>
          {neighbors.map((entry) => (
            <span key={entry.instanceId} className="grid size-8 place-items-center opacity-40">
              {icon(entry)}
            </span>
          ))}
        </div>
        <div className="flex min-w-0 flex-1 flex-col p-3">
          <p dir="auto" className="truncate text-sm font-medium text-foreground">
            {name}
          </p>
          <p className="truncate text-xs text-muted-foreground">{brand}</p>
          <div className="mt-3 flex flex-col gap-1">
            {SAMPLE_MODEL_WIDTHS.map((width, index) => (
              <div
                key={width}
                className={cn(
                  "flex h-8 items-center rounded-md px-2",
                  index === 0 && "bg-foreground/5",
                )}
              >
                <span className={cn("h-2 rounded-full bg-foreground/10", width)} />
              </div>
            ))}
          </div>
        </div>
      </div>
      <figcaption className="text-center text-xs text-muted-foreground">
        <T>How it looks in the model picker</T>
      </figcaption>
    </figure>
  );
}
