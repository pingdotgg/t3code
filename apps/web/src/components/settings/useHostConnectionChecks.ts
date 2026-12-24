import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { SshDeviceHostConfig } from "@t3tools/contracts/device";
import { readEnvironmentScope } from "../../state/session";
import { useRef, useState } from "react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { deviceEnvironment } from "../../state/device";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  checkDeviceHostConnections,
  deviceHostConnectionKey,
  type DeviceHostCheck,
  type DeviceHostCheckTarget,
} from "@t3tools/client-runtime/device-sources";
import { useMessages, msg } from "gt-react";

export function useHostConnectionChecks(targets: ReadonlyArray<DeviceHostCheckTarget>) {
  const m = useMessages();
  const test = useAtomCommand(deviceEnvironment.testHost, { reportFailure: false });
  const [checks, setChecks] = useState<Record<string, Record<string, DeviceHostCheck>>>({});
  const running = useRef(new Set<string>());
  const testConnection = (host: SshDeviceHostConfig) => {
    const key = deviceHostConnectionKey(host);
    if (running.current.has(key)) return;
    running.current.add(key);
    setChecks((current) => ({ ...current, [key]: {} }));
    const results: Record<string, DeviceHostCheck> = {};
    return checkDeviceHostConnections(
      targets,
      host,
      async (environmentId, input) => {
        if (!readEnvironmentScope(environmentId, AuthSettingsWriteScope)) {
          throw new Error(m(msg("This connection cannot test device hosts.")));
        }
        const result = await test({ environmentId, input });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        return result.value;
      },
      (environmentId, result) => {
        results[environmentId] = result;
        setChecks((current) => ({
          ...current,
          [key]: { ...current[key], [environmentId]: result },
        }));
      },
      m,
    )
      .then(() => results)
      .finally(() => running.current.delete(key));
  };
  return { checks, testConnection };
}
