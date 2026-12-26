import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { T, useGT } from "gt-react";

import type { EnvironmentPresentation } from "~/state/environments";
import { textDirection } from "~/textDirection";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";

/** Picks among `useAccessEnvironment`'s candidates. */
export function AccessEnvironmentSelect({
  candidates,
  value,
  onChange,
}: {
  readonly candidates: ReadonlyArray<EnvironmentPresentation>;
  readonly value: EnvironmentId;
  readonly onChange: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger size="sm" className="w-auto max-w-72" aria-label={gt`Environment`}>
        <SelectValue>
          {(selected: EnvironmentId) => {
            const environment = candidates.find(
              (candidate) => candidate.environmentId === selected,
            );
            if (!environment) return null;
            const label = settingsScopeEnvironmentLabel(environment, candidates);
            return <span dir={textDirection(label)}>{label}</span>;
          }}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {candidates.map((environment) => {
          const label = settingsScopeEnvironmentLabel(environment, candidates);
          return (
            <SelectItem
              hideIndicator
              key={environment.environmentId}
              value={environment.environmentId}
            >
              <span className="flex min-w-0 items-center gap-2">
                <EnvironmentMachineIcon
                  aria-hidden
                  kind={resolveEnvironmentMachineKind(environment.serverConfig)}
                  className="size-3.5 shrink-0"
                />
                <span className="min-w-0 truncate" dir={textDirection(label)}>
                  {label}
                </span>
                {environment.connection.phase !== "connected" ? (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    <T>Offline</T>
                  </span>
                ) : null}
              </span>
            </SelectItem>
          );
        })}
      </SelectPopup>
    </Select>
  );
}
