import { useGT } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import {
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
} from "@t3tools/shared/usageLimits";
import { useState } from "react";
import { GaugeIcon } from "lucide-react";

import { environmentPresentations } from "../../state/presentation";
import { toggleTvUsage, useTvMode } from "../../tvMode";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { providerClients } from "../settings/providerDriverMeta";
import { tvGauge } from "./tvHub.logic";

/** Remaining subscription limits as cell gauges. Now is fixed at mount, like Usage. */
export function TvUsageHud() {
  const gt = useGT();
  const { usageVisible = true } = useTvMode();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const [now] = useState(Date.now);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  if (pools.length === 0) return null;
  return (
    <div className="flex min-w-0 max-w-[60%] items-start gap-2">
      {usageVisible && (
        <dl
          data-tv="gauges"
          className="max-h-[5rem] overflow-y-auto overscroll-contain"
          aria-label={gt`Usage limits left`}
        >
          {pools.flatMap((pool) =>
            displayLimitWindows(pool).map((window) => {
              const gauge = tvGauge(window.remainingPercent);
              const label = `${providerClients.get(pool.driver)?.label ?? pool.driver} ${window.label}`;
              return (
                <div key={`${pool.driver}:${window.kind}:${window.id}`} data-level={gauge.level}>
                  <SharedTooltipTrigger render={<dt className="truncate" />} label={label}>
                    {label}
                  </SharedTooltipTrigger>
                  <dd>
                    <span data-tv="cells" className="max-md:hidden!" aria-hidden>
                      {Array.from({ length: gauge.cells }, (_, cell) => (
                        <i key={cell} data-full={cell < gauge.full ? "" : undefined} />
                      ))}
                    </span>
                    {window.remainingPercent}%
                  </dd>
                </div>
              );
            }),
          )}
        </dl>
      )}
      <SharedTooltipTrigger
        label={`${gt`Usage limits`} (Shift+U)`}
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={gt`Usage limits`}
            aria-expanded={usageVisible}
            aria-keyshortcuts="Shift+U"
            onClick={toggleTvUsage}
          />
        }
      >
        <GaugeIcon />
      </SharedTooltipTrigger>
    </div>
  );
}
