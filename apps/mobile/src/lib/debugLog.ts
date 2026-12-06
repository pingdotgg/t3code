import { deviceLogEnabled, writeDeviceLog } from "../features/diagnostics/deviceLogBridge";

export interface DebugLogger {
  readonly isEnabled: () => boolean;
  readonly log: (event: string, data?: Record<string, unknown>) => void;
}

function globalValue(name: string): unknown {
  return typeof globalThis === "undefined"
    ? undefined
    : (globalThis as Record<string, unknown>)[name];
}

export function createDebugLogger(namespace: string): DebugLogger {
  const isConsoleEnabled = () => {
    const filter = globalValue("__T3_DEBUG__");
    return filter === true || (Array.isArray(filter) && filter.includes(namespace));
  };
  const isEnabled = () => isConsoleEnabled() || deviceLogEnabled();
  const log = (event: string, data?: Record<string, unknown>) => {
    const toConsole = isConsoleEnabled();
    if (!toConsole && !deviceLogEnabled()) {
      return;
    }
    const line = `[t3-${namespace}] ${event}`;
    if (toConsole) {
      if (data === undefined) {
        console.log(line);
      } else {
        console.log(line, data);
      }
      return;
    }
    writeDeviceLog("debug", data === undefined ? [line] : [line, data]);
  };
  return { isEnabled, log };
}
