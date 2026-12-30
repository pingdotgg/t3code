// CoreGraphics registers osascript as a foreground app. Go background-only first to avoid a Dock tile.
ObjC.import("AppKit");
$.NSApplication.sharedApplication.setActivationPolicy($.NSApplicationActivationPolicyProhibited);
ObjC.import("CoreGraphics");
ObjC.import("unistd");
ObjC.import("stdlib");

// AppKit requires Accessibility for global key events. Check without prompting.
function monitorModifiers(observe) {
  try {
    ObjC.import("ApplicationServices");
    if (!$.AXIsProcessTrusted()) return null;
    // Keep typing and modifier changes in event order even if callbacks arrive late.
    // Never read key codes or characters.
    return $.NSEvent.addGlobalMonitorForEventsMatchingMaskHandler(
      $.NSEventMaskFlagsChanged | $.NSEventMaskKeyDown,
      (event) => observe(event.modifierFlags, event.type === $.NSEventTypeKeyDown, event.timestamp),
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
  // Subscribe before sampling so a release during setup can't block the next shortcut.
  const monitor = monitorModifiers(observe);
  let previous = flags() & both;
  let startedAt;
  // A hold already in progress at startup or used for typing must end before we can capture.
  let blocked = previous !== 0;
  function observe(modifiers, typed, timestamp) {
    const held = modifiers & both;
    if (previous === 0) startedAt = timestamp;
    if (held === 0) blocked = false;
    else if (typed) blocked = true;
    if (held === both && previous !== both && !blocked) {
      // AppKit omits system shortcuts such as Command-Tab. Only count a key-down
      // inside this hold, not one typed after the pair while callbacks were queued.
      if (timestamp !== undefined) {
        const lastKeyDown =
          $.NSProcessInfo.processInfo.systemUptime -
          $.CGEventSourceSecondsSinceLastEventType(0, $.kCGEventKeyDown);
        blocked = lastKeyDown >= startedAt && lastKeyDown <= timestamp;
      }
      if (!blocked) console.log("trigger");
    }
    previous = held;
  }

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
