import { msg, T, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";
import type { DeviceToolVersions as ToolVersions } from "@t3tools/contracts/device";
import { InlineButton } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "~/components/ui/popover";

export function DeviceToolVersions({
  tools,
  action,
  kind,
}: {
  tools: ToolVersions | undefined;
  action?: ReactNode;
  kind: keyof ToolVersions;
}) {
  const selected = tools?.[kind];
  const version =
    selected?.runningVersion ??
    (selected?.installedVersions.includes(selected.requiredVersion)
      ? selected.requiredVersion
      : selected?.installedVersions
          .toSorted((a, b) => a.localeCompare(b, undefined, { numeric: true }))
          .at(-1));
  const gt = useGT();
  const m = useMessages();
  const label = kind === "hub" ? msg("Device hub") : msg("Agent device");
  return (
    <Popover>
      <PopoverTrigger
        aria-label={
          version
            ? gt`${{ tool: m(label) }}: version ${{ version }}. Show details`
            : selected
              ? gt`${{ tool: m(label) }}: not installed. Show details`
              : gt`${{ tool: m(label) }}: version unknown. Show details`
        }
        render={<InlineButton tone="muted" />}
      >
        {version ? `v${version}` : selected ? gt`Not installed` : gt`Version unknown`}
      </PopoverTrigger>
      <PopoverPopup align="end" width="md">
        <PopoverTitle>{m(label)}</PopoverTitle>
        {selected ? (
          <div className="mt-4 divide-y divide-border/50">
            <div className="space-y-2 py-3 first:pt-0 last:pb-0">
              <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-xs">
                <dt className="text-muted-foreground">
                  <T context="running tool version">Running</T>
                </dt>
                <dd className="text-right font-mono">
                  {selected.runningVersion ?? gt`Not running`}
                </dd>
                <dt className="text-muted-foreground">
                  <T context="required tool version">Required</T>
                </dt>
                <dd className="text-right font-mono">{selected.requiredVersion}</dd>
                <dt className="text-muted-foreground">
                  <T context="installed tool versions">Installed</T>
                </dt>
                <dd className="text-right font-mono break-words">
                  {selected.installedVersions.join(", ") || gt({ context: "no versions" })`None`}
                </dd>
              </dl>
            </div>
          </div>
        ) : (
          <p className="mt-3 text-xs text-muted-foreground">
            <T>Versions have not been checked.</T>
          </p>
        )}
        <p className="mt-4 border-t border-border/50 pt-3 text-xs text-muted-foreground">
          {gt`Tools update automatically on this host when needed.`}
        </p>
        {action ? <div className="mt-3">{action}</div> : null}
      </PopoverPopup>
    </Popover>
  );
}
