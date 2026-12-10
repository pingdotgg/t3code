import type { OrchestrationV2ProviderSession } from "@t3tools/contracts";
import { T } from "gt-react";
import { LayersIcon, PuzzleIcon, ZapIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "../ui/badge";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

const pluginNames: Readonly<Record<string, string>> = {
  "magic-context": "Magic Context",
  "pi-lazy": "Pi Lazy",
};

function Count({ value, children }: { value: string; children: ReactNode }) {
  return (
    <span className="inline-flex items-baseline gap-1">
      <strong className="font-semibold text-foreground">{value}</strong>
      {children}
    </span>
  );
}

function statusValue(key: string, text: string) {
  if (key === "pi-lazy") {
    const counts = /^lazy (\d+)↑ (\d+)· (\d+)⚡(?: (\d+)✗)?( restart required)?$/u.exec(text);
    if (counts) {
      return (
        <span className="inline-flex items-baseline gap-x-3">
          <Count value={counts[1]!}>
            <T>loaded</T>
          </Count>
          <Count value={counts[2]!}>
            <T>pending</T>
          </Count>
          <Count value={counts[3]!}>
            <T>eager</T>
          </Count>
          {counts[4] && (
            <Count value={counts[4]}>
              <T>errors</T>
            </Count>
          )}
          {counts[5] && (
            <span className="text-warning-foreground">
              <T>restart required</T>
            </span>
          )}
        </span>
      );
    }
  } else if (key === "magic-context") {
    const usage =
      /^mc: (?:\d+(?:\.\d+)?[KM]?|--) \((\d+)%\) · (idle|historian|recomp|⚠ historian failed)$/u.exec(
        text,
      );
    if (usage) {
      return (
        <span className="inline-flex items-center gap-2">
          <span
            aria-hidden
            className="inline-flex h-1.5 w-16 overflow-hidden rounded-full bg-muted-foreground/20"
          >
            <span
              className="h-full rounded-full bg-info-foreground"
              style={{ width: `${Math.min(100, Number(usage[1]))}%` }}
            />
          </span>
          <strong className="font-semibold text-foreground">{usage[1]}%</strong>
          <Badge size="sm" variant="secondary">
            {usage[2]}
          </Badge>
        </span>
      );
    }
  }
  return text;
}

export function extensionStatusBannerItems(
  statuses: NonNullable<OrchestrationV2ProviderSession["extensionStatuses"]>,
): ComposerBannerStackItem[] {
  return statuses.map(({ key, text }) => {
    const magic = key === "magic-context";
    const lazy = key === "pi-lazy";
    return {
      id: `pi-extension-status:${key}`,
      variant: "default",
      icon: magic ? <LayersIcon /> : lazy ? <ZapIcon /> : <PuzzleIcon />,
      title: (
        <span className="inline-grid grid-cols-[7.75rem_minmax(0,1fr)] items-baseline gap-x-2 align-middle">
          <span className="truncate font-medium" title={key}>
            {Object.hasOwn(pluginNames, key) ? pluginNames[key] : key}
          </span>
          <span className="text-muted-foreground tabular-nums">{statusValue(key, text)}</span>
        </span>
      ),
    };
  });
}
