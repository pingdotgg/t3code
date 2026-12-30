// CoreGraphics registers osascript as a foreground app. Go background-only first to avoid a Dock tile.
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
    // Keep typing and modifier changes in event order even if callbacks arrive late.
    // Only the event kind and modifier flags matter. Never read key codes or characters.
    return $.NSEvent.addGlobalMonitorForEventsMatchingMaskHandler(
      $.NSEventMaskFlagsChanged | $.NSEventMaskKeyDown,
      (event) => observe(event.modifierFlags, event.type === $.NSEventTypeKeyDown),
    );
  } catch {
    return null;
  }
}

// oxlint-disable-next-line no-unused-vars -- osascript calls run as the script entry point.
function run(argv) {
  const both = Number(argv[0]) | Number(argv[1]);
  const flags = () => $.CGEventSourceFlagsState(0);
  const keyDowns = () => $.CGEventSourceCounterForEventType(0, $.kCGEventKeyDown);
  let active = false;
  // A hold already in progress at startup or used for typing must end before we can capture.
  let blocked = (flags() & both) !== 0;
  function observe(modifiers, typed) {
    const held = modifiers & both;
    if (held === 0) blocked = false;
    else if (typed) blocked = true;
    if (held === both && !active && !blocked) console.log("trigger");
    active = held === both;
  }

  // A short overlap can fall entirely between polls when macOS throttles background timers.
  const monitor = monitorModifiers(observe);
  const polling = !monitor || monitor.isNil();
  let lastKeyDowns = keyDowns();
  $.NSTimer.scheduledTimerWithTimeIntervalRepeatsBlock(polling ? 0.02 : 1, true, () => {
    if ($.getppid() === 1) $.exit(0);
    if (!polling) return;
    const modifiers = flags();
    const count = keyDowns();
    observe(modifiers, count !== lastKeyDowns);
    lastKeyDowns = count;
  });
  console.log("ready");
  return $.NSApplication.sharedApplication.run;
}
