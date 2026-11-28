import {
  inferJcodeInnerProviderId,
  readJcodeProviderOption,
  resolveJcodeInnerProvider,
  type JcodeInnerProvider,
} from "@t3tools/shared/jcodeInnerProvider";
import { useGT } from "gt-react";

import { JcodeIcon } from "../components/chat/JcodeIcon";
import { ProviderInstanceIcon } from "../components/chat/ProviderInstanceIcon";
import type { SidebarProviderEntry } from "../components/sidebar/SidebarThreadRow";

type JcodeThread = { readonly modelSelection: Parameters<typeof sidebarJcodeHarness>[1] };

/** The backend a Jcode thread routes to, shown in place of the Jcode harness icon. */
function sidebarJcodeHarness(
  driverKind: string | null,
  modelSelection: {
    readonly model: string;
    readonly options?: Parameters<typeof readJcodeProviderOption>[0];
  },
): JcodeInnerProvider | null {
  if (driverKind !== "jcode") return null;
  return (
    resolveJcodeInnerProvider(readJcodeProviderOption(modelSelection.options)) ??
    resolveJcodeInnerProvider(inferJcodeInnerProviderId(modelSelection.model))
  );
}

/** The row icon for a Jcode thread, or null to keep the provider's own icon. */
export function jcodeProviderIcon(entry: SidebarProviderEntry, thread: JcodeThread) {
  const harness = sidebarJcodeHarness(entry.driverKind, thread.modelSelection);
  return harness ? <SidebarJcodeProviderIcon entry={entry} harness={harness} /> : null;
}

/** The tooltip's provider row for a Jcode thread, or null to keep the provider's own row. */
export function jcodeTooltipRow(
  thread: JcodeThread,
  providerEntry: SidebarProviderEntry | null,
  showInstanceBadge: boolean,
  modelLabel: string,
) {
  const harness = sidebarJcodeHarness(providerEntry?.driverKind ?? null, thread.modelSelection);
  if (!harness) return null;
  return (
    <SidebarJcodeTooltipProvider
      harness={harness}
      providerEntry={providerEntry}
      showInstanceBadge={showInstanceBadge}
      modelLabel={modelLabel}
    />
  );
}

function SidebarJcodeProviderIcon(props: {
  entry: SidebarProviderEntry;
  harness: JcodeInnerProvider;
}) {
  return (
    <span className="inline-flex shrink-0 items-center">
      <span className="relative inline-flex">
        <ProviderInstanceIcon
          driverKind={props.harness.driverKind}
          displayName={props.harness.label}
          accentColor={props.entry.accentColor}
          acpRegistryAgentId={props.entry.acpRegistryAgentId}
          acpRegistryIconUrl={props.entry.acpRegistryIconUrl}
          showBadge={false}
          size="compact"
          iconClassName="opacity-60"
        />
        <JcodeIcon className="pointer-events-none absolute -right-1 -bottom-0.5 size-2 rounded-full bg-background" />
      </span>
    </span>
  );
}

function SidebarJcodeTooltipProvider(props: {
  harness: JcodeInnerProvider;
  providerEntry: SidebarProviderEntry | null;
  showInstanceBadge: boolean;
  modelLabel: string;
}) {
  const gt = useGT();
  const { harness, providerEntry } = props;
  return (
    <div className="flex min-w-0 items-center gap-2">
      <ProviderInstanceIcon
        driverKind={harness.driverKind}
        displayName={harness.label}
        accentColor={providerEntry?.accentColor}
        acpRegistryAgentId={providerEntry?.acpRegistryAgentId}
        acpRegistryIconUrl={providerEntry?.acpRegistryIconUrl}
        showBadge={props.showInstanceBadge && providerEntry?.accentColor !== undefined}
        badgeContent="none"
        badgeClassName="h-2 min-w-2 px-0"
        iconClassName="size-3 shrink-0 opacity-60"
      />
      <div className="min-w-0 truncate text-foreground/75">
        {gt("{model} · {harness} via Jcode", { model: props.modelLabel, harness: harness.label })}
      </div>
    </div>
  );
}
