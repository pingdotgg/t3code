// Window bounds/PIDs need no Screen Recording grant. Match the bundle id to avoid localized titles.
// Keep one osascript process while Settings moves.
ObjC.import("CoreGraphics");
ObjC.import("AppKit");
ObjC.import("unistd");
// oxlint-disable-next-line no-unused-vars -- osascript calls run as the script entry point.
function run() {
  let previous = "";
  while ($.getppid() !== 1) {
    const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(
      "com.apple.systempreferences",
    );
    let result = null;
    if (apps.count > 0) {
      const pid = apps.objectAtIndex(0).processIdentifier;
      const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
      const list = $.CGWindowListCopyWindowInfo(
        $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements,
        $.kCGNullWindowID,
      );
      if (list) {
        $.CFMakeCollectable(list);
        const count = $.CFArrayGetCount(list);
        // The list runs front to back, so Settings windows before the last large one are its dialogs.
        let windowInFront = false;
        for (let i = 0; i < count; i++) {
          const w = ObjC.castRefToObject($.CFArrayGetValueAtIndex(list, i));
          if (
            w.objectForKey("kCGWindowOwnerPID").js !== pid ||
            w.objectForKey("kCGWindowLayer").js !== 0
          )
            continue;
          const b = ObjC.deepUnwrap(w.objectForKey("kCGWindowBounds"));
          const dialogOpen = windowInFront;
          windowInFront = true;
          if (b.Width < 500 || b.Height < 350) continue;
          result = {
            x: b.X,
            y: b.Y,
            width: b.Width,
            height: b.Height,
            frontmost: !front.isNil() && front.processIdentifier === pid,
            dialogOpen,
          };
        }
      }
    }
    const line = JSON.stringify(result);
    if (line !== previous) {
      const data = $(line + "\n").dataUsingEncoding($.NSUTF8StringEncoding);
      $.NSFileHandle.fileHandleWithStandardOutput.writeData(data);
      previous = line;
    }
    $.NSThread.sleepForTimeInterval(result && result.frontmost ? 0.5 : 1);
  }
}
