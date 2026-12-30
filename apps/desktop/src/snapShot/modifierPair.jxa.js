// CoreGraphics registers osascript as a foreground app; go background-only first to avoid a Dock tile.
ObjC.import("AppKit");
$.NSApplication.sharedApplication.setActivationPolicy($.NSApplicationActivationPolicyProhibited);
ObjC.import("CoreGraphics");
ObjC.import("unistd");
ObjC.import("stdlib");

// Don't prompt for Input Monitoring. SnapShot also works with just Screen Recording.
function monitorModifiers(observe) {
  try {
    ObjC.bindFunction("CGPreflightListenEventAccess", ["bool", []]);
    if (!$.CGPreflightListenEventAccess()) return null;
    return $.NSEvent.addGlobalMonitorForEventsMatchingMaskHandler(
      $.NSEventMaskFlagsChanged,
      (event) => observe(event.modifierFlags, event.timestamp),
    );
  } catch {
    return null;
  }
}

// oxlint-disable-next-line no-unused-vars -- osascript calls run as the script entry point.
function run(argv) {
  const both = Number(argv[0]) | Number(argv[1]);
  const uptime = () => $.NSProcessInfo.processInfo.systemUptime;
  const lastKeyDown = () =>
    uptime() - $.CGEventSourceSecondsSinceLastEventType(0, $.kCGEventKeyDown);
  let previous = 0;
  let since = uptime();
  function observe(flags, at) {
    const current = flags & both;
    // A key typed since the press began means rolled modifiers while typing, not a deliberate
    // press. Events carry the time the first key went down, so a late callback still compares
    // against the real press. Polling can miss that moment, so it uses the last idle sample.
    if (polling ? current === 0 : previous === 0) since = at;
    if (current === both && previous !== both && lastKeyDown() < since) console.log("trigger");
    previous = current;
  }

  // A short overlap can fall entirely between polls when macOS throttles background timers.
  const monitor = monitorModifiers(observe);
  const polling = !monitor || monitor.isNil();
  $.NSTimer.scheduledTimerWithTimeIntervalRepeatsBlock(polling ? 0.02 : 1, true, () => {
    if ($.getppid() === 1) $.exit(0);
    if (polling) observe($.CGEventSourceFlagsState(0), uptime());
  });
  console.log("ready");
  return $.NSApplication.sharedApplication.run;
}
