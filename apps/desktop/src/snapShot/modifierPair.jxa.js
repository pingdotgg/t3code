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
      (event) => observe(event.modifierFlags),
    );
  } catch {
    return null;
  }
}

// oxlint-disable-next-line no-unused-vars -- osascript calls run as the script entry point.
function run(argv) {
  const both = Number(argv[0]) | Number(argv[1]);
  const keyDowns = () => $.CGEventSourceCounterForEventType(0, $.kCGEventKeyDown);
  let previous = 0;
  let initialKeyDowns = keyDowns();
  function observe(flags) {
    const current = flags & both;
    // Ignore rolled Shifts while typing. Polling can miss the first press, so use the last
    // idle sample there. With events we can start counting exactly when the first key goes down.
    if (current === 0 || (!polling && previous === 0)) initialKeyDowns = keyDowns();
    if (current === both && previous !== both && keyDowns() === initialKeyDowns) {
      console.log("trigger");
    }
    previous = current;
  }

  // A short overlap can fall entirely between polls when macOS throttles background timers.
  const monitor = monitorModifiers(observe);
  const polling = !monitor || monitor.isNil();
  $.NSTimer.scheduledTimerWithTimeIntervalRepeatsBlock(polling ? 0.02 : 1, true, () => {
    if ($.getppid() === 1) $.exit(0);
    if (polling) observe($.CGEventSourceFlagsState(0));
  });
  console.log("ready");
  return $.NSApplication.sharedApplication.run;
}
