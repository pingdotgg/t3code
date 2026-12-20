// Prints the frontmost app, then every app that becomes frontmost. Run with `osascript -l JavaScript`.
ObjC.import("AppKit");
ObjC.import("Foundation");
const out = $.NSFileHandle.fileHandleWithStandardOutput;
const emit = (name) => out.writeData($(`${name}\n`).dataUsingEncoding($.NSUTF8StringEncoding));
ObjC.registerSubclass({
  name: "FrontObserver",
  methods: {
    "activated:": {
      types: ["void", ["id"]],
      implementation: function (note) {
        emit(ObjC.unwrap(note.userInfo.objectForKey("NSWorkspaceApplicationKey").localizedName));
      },
    },
  },
});
const observer = $.FrontObserver.alloc.init;
$.NSWorkspace.sharedWorkspace.notificationCenter.addObserverSelectorNameObject(
  observer,
  "activated:",
  "NSWorkspaceDidActivateApplicationNotification",
  $(),
);
emit(ObjC.unwrap($.NSWorkspace.sharedWorkspace.frontmostApplication.localizedName));
while (true) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(1));
