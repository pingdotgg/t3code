import type { EnvironmentId } from "@t3tools/contracts";

import { MachineLoadGauges, useMachineLoad } from "../chat/ThreadDetailsMachineLoad";

/** A machine's CPU, memory and disk under its environment row, side by side where there is room. */
export function EnvironmentMachineLoad({
  environmentId,
  active,
}: {
  readonly environmentId: EnvironmentId;
  readonly active: boolean;
}) {
  const load = useMachineLoad(environmentId, active);
  if (load === null) return null;
  return (
    <div className="@container/machine-load">
      <div className="-mx-2.5 mt-1 grid grid-cols-[auto_minmax(1.5rem,1fr)_auto] gap-x-3 text-xs @min-[36rem]/machine-load:grid-cols-[repeat(3,auto_minmax(1.5rem,1fr)_auto)]">
        <MachineLoadGauges load={load} tooltipSide="top" allDisks />
      </div>
    </div>
  );
}
