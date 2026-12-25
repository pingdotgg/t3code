// CoreGraphics registers osascript as a foreground app; go background-only first to avoid a Dock tile.
// A key typed since the pair was last fully up means the overlap came from typing (rolled Shifts
// for consecutive capitals, or a lost key-up), not a deliberate press, so it does not trigger.
ObjC.import("AppKit");
$.NSApplication.sharedApplication.setActivationPolicy($.NSApplicationActivationPolicyProhibited);
ObjC.import("CoreGraphics");
ObjC.import("unistd");
// oxlint-disable-next-line no-unused-vars -- osascript calls run as the script entry point.
function run(argv) {
  const left = Number(argv[0]);
  const right = Number(argv[1]);
  const both = left | right;
  const keyDowns = () => $.CGEventSourceCounterForEventType(0, $.kCGEventKeyDown);
  let active = false;
  let idleKeyDowns = keyDowns();
  console.log("ready");
  while ($.getppid() !== 1) {
    const flags = $.CGEventSourceFlagsState(0);
    const pressed = (flags & both) === both;
    if (pressed && !active && keyDowns() === idleKeyDowns) console.log("trigger");
    active = pressed;
    if ((flags & both) === 0) idleKeyDowns = keyDowns();
    delay(0.05);
  }
  return "orphaned";
}
