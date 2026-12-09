import { useAtomMount, useAtomSet, useAtomValue } from "@effect/atom-react";
import type { DeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import type { DeviceActionInput, DeviceSummary, EnvironmentId } from "@t3tools/contracts";
import { useRef, useState } from "react";
import {
  deviceDetailAtom,
  deviceDetailPollAtom,
  deviceDetailReadAtom,
  deviceEnvironment,
} from "~/state/device";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { deviceForegroundAtom, NO_FOREGROUND_ATOM, NOOP_ATOM } from "./deviceHubAtoms";

type ActionBody = DeviceActionInput extends infer A
  ? A extends { readonly type: string }
    ? Omit<A, "hostId" | "deviceId">
    : never
  : never;

/** Mount keyed by device. */
export function useDeviceControls(options: {
  environmentId: EnvironmentId;
  device: DeviceSummary;
  access: DeviceHubAccess | null;
  visible: boolean;
  /** Keep the foreground app current, as the tools panel shows and targets it. */
  followForeground?: boolean;
}) {
  const { environmentId, device, access, visible, followForeground = false } = options;
  const runAction = useAtomCommand(deviceEnvironment.action, { reportFailure: false });
  const { hostId, id: deviceId } = device;
  const key = { environmentId, hostId, deviceId };
  const { detail, error } = useAtomValue(deviceDetailAtom(key));
  const setView = useAtomSet(deviceDetailAtom(key));
  // Only iOS pushes foreground changes; Android's come from rereading the device.
  useAtomMount(
    !visible
      ? NOOP_ATOM
      : followForeground && device.platform === "android"
        ? deviceDetailPollAtom(key)
        : deviceDetailReadAtom(key),
  );
  const foreground = useAtomValue(
    access && visible
      ? deviceForegroundAtom({ access, platform: device.platform, deviceId })
      : NO_FOREGROUND_ATOM,
  );
  const [pending, setPending] = useState(false);
  // Hiding does not cancel host commands, so actions stay serialized until settlement
  // rather than letting a reopened panel race the previous command.
  const busy = useRef(false);

  const available = detail !== null && visible;
  const act = async (body: ActionBody) => {
    if (busy.current || !available) return false;
    busy.current = true;
    setPending(true);
    setView((current) => ({ ...current, error: null }));
    return runAction({
      environmentId,
      input: { hostId, deviceId, ...body } as DeviceActionInput,
    })
      .then((result) => {
        setView((current) =>
          result._tag === "Success"
            ? { detail: result.value, error: null }
            : { ...current, error: formatEnvironmentQueryError(result.cause) },
        );
        return result._tag === "Success";
      })
      .finally(() => {
        busy.current = false;
        setPending(false);
      });
  };

  return {
    detail,
    pending,
    error,
    act,
    disabled: pending || !detail || !visible,
    foregroundApp: foreground === undefined ? (detail?.foregroundApp ?? null) : foreground,
  };
}

export type DeviceControls = ReturnType<typeof useDeviceControls>;
