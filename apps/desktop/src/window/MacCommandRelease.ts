// oxlint-disable effecttsgo/global-timers -- The sample timer is owned by the Electron window input lifecycle.

const SAMPLE_INTERVAL_MS = 100;
const COMBINED_SESSION_STATE = 0;
const COMMAND_FLAG = 0x0010_0000n;

let commandReader: Promise<() => boolean> | undefined;

function loadCommandReader() {
  return (commandReader ??= import("ffi-rs").then(({ DataType, load, open }) => {
    const library = "t3-macos-modifier-state";
    open({ library, path: "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics" });
    return () => {
      const flags = load({
        library,
        funcName: "CGEventSourceFlagsState",
        retType: DataType.BigInt,
        paramsType: [DataType.I32],
        paramsValue: [COMBINED_SESSION_STATE],
      }) as bigint;
      return (flags & COMMAND_FLAG) !== 0n;
    };
  }));
}

export function makeMacCommandReleaseWatcher(
  onReset: () => void,
  onReadFailure: (cause: unknown) => void,
) {
  let pending: NodeJS.Timeout | undefined;
  let unavailable = false;

  const stop = () => {
    clearTimeout(pending);
    pending = undefined;
  };
  const reset = () => {
    if (pending === undefined) return;
    stop();
    onReset();
  };
  // The switcher can consume Command up without deactivating the selected app.
  const sample = () => {
    const scheduled = setTimeout(async () => {
      let held: boolean;
      try {
        const isCommandDown = await loadCommandReader();
        if (pending !== scheduled) return;
        held = isCommandDown();
      } catch (cause) {
        if (pending !== scheduled) return;
        stop();
        unavailable = true;
        onReadFailure(cause);
        return;
      }
      if (held) sample();
      else reset();
    }, SAMPLE_INTERVAL_MS);
    pending = scheduled.unref();
  };

  return {
    start: () => {
      if (pending === undefined && !unavailable) sample();
    },
    stop,
    reset,
  };
}
