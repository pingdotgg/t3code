import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import type { RightPanelSurface } from "~/rightPanelStore";
import { useDeviceState } from "~/state/device";
import { textDirection } from "~/textDirection";

export function DeviceTabTooltip(props: {
  readonly surface: Extract<RightPanelSurface, { kind: "device" }>;
  readonly environmentId: EnvironmentId | null;
  readonly title: string;
}) {
  const gt = useGT();
  const target = props.surface.target;
  const { state } = useDeviceState(target ? props.environmentId : null);
  const device = target
    ? state.devices.find((entry) => entry.hostId === target.hostId && entry.id === target.deviceId)
    : undefined;
  const host = target ? state.hosts.find((entry) => entry.id === target.hostId) : undefined;
  return (
    <div className="flex flex-col gap-0.5">
      <span dir={textDirection(props.title)}>{props.title}</span>
      {target ? (
        <span className="text-muted-foreground">
          {host?.label ?? gt("Device host")} ·{" "}
          {device?.version ?? (target.platform === "ios" ? "iOS" : "Android")}
        </span>
      ) : null}
    </div>
  );
}
