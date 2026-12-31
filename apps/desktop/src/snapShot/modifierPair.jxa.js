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
  const flags = () => $.CGEventSourceFlagsState(0);
  const keyDowns = () => $.CGEventSourceCounterForEventType(0, $.kCGEventKeyDown);
  // Subscribe before sampling so a release during setup can't block the next shortcut.
  const monitor = monitorModifiers(observe);
  const polling = !monitor || monitor.isNil();
  let previous = flags() & both;
  let startedAt;
  let idleKeyDowns = polling && previous === 0 ? keyDowns() : undefined;
  function observe(modifiers, timestamp) {
    const held = modifiers & both;
    if (polling && held === 0) idleKeyDowns = keyDowns();
    if (previous === 0) startedAt = timestamp;
    if (held === both && previous !== both) {
      // AppKit omits system shortcuts like Command-Tab. A later key-down can hide
      // one during the hold, so require no typing through dispatch. A hold already
      // in progress at startup has no known start and must be released first.
      const clean = polling
        ? keyDowns() === idleKeyDowns
        : startedAt !== undefined &&
          $.CGEventSourceSecondsSinceLastEventType(0, $.kCGEventKeyDown) >
            $.NSProcessInfo.processInfo.systemUptime - startedAt;
      if (clean) console.log("trigger");
    }
    previous = held;
  }

  $.NSTimer.scheduledTimerWithTimeIntervalRepeatsBlock(polling ? 0.02 : 1, true, () => {
    if ($.getppid() === 1) $.exit(0);
    if (polling) observe(flags());
  });
  console.log("ready");
  return $.NSApplication.sharedApplication.run;
}
