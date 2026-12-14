// The clock that stops while the machine sleeps, for time limits on work that can only go on while it is awake. A
// machine asleep with its lid closed wakes for seconds without a network, so a limit that counts sleep runs out then.

/** Darwin's CLOCK_UPTIME_RAW: mach_absolute_time, in nanoseconds. */
const CLOCK_UPTIME_RAW = 8;

/**
 * Each platform's awake clock where performance.now() counts sleep. The kernel is read in this process: a reader
 * started as a child (osascript, PowerShell) takes seconds to start on a loaded machine, and one that runs out of its
 * own limit would end the wait it measures.
 */
const KERNEL_CLOCKS = {
  darwin(dlopen) {
    const { functions } = dlopen("/usr/lib/libSystem.B.dylib", {
      clock_gettime_nsec_np: { arguments: ["int32"], return: "uint64" },
    });
    return () => Number(functions.clock_gettime_nsec_np(CLOCK_UPTIME_RAW)) / 1e6;
  },
  win32(dlopen) {
    // The precise call, since the plain one is up to a clock tick behind: a call stopped at its limit would read as
    // one that had time left. Both leave out sleep and hibernation.
    const { functions } = dlopen("KernelBase.dll", {
      QueryUnbiasedInterruptTimePrecise: { arguments: ["buffer"], return: "void" },
    });
    const count = new BigUint64Array(1);
    return () => {
      functions.QueryUnbiasedInterruptTimePrecise(count);
      return Number(count[0]) / 1e4;
    };
  },
};

/**
 * node:ffi without the ExperimentalWarning it prints as it loads: a landing's stderr is read for what went wrong, and
 * this line would show in every landing. Other warnings still print.
 */
function loadQuietFfi() {
  const emitWarning = process.emitWarning;
  process.emitWarning = (warning, type, ...rest) => {
    if (type === "ExperimentalWarning" && String(warning).startsWith("FFI ")) return;
    emitWarning.call(process, warning, type, ...rest);
  };
  try {
    return require("node:ffi");
  } finally {
    process.emitWarning = emitWarning;
  }
}

/** The awake clock of `platform`, opened at its first read. Linux's monotonic clock stops in a suspend by itself. */
function awakeClockFor(platform, loadFfi = loadQuietFfi) {
  const open = KERNEL_CLOCKS[platform];
  if (!open) return () => performance.now();
  let read = null;
  return () => {
    read ??= open(loadFfi().dlopen);
    return read();
  };
}

/** Milliseconds the machine has been awake, for a span inside one process. */
// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime; tests pass awakeClock.
const awakeNow = awakeClockFor(process.platform);

module.exports = { awakeClockFor, awakeNow };
