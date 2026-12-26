import * as NodeWorkerThreads from "node:worker_threads";

// Node mode skips AppKit registration. Without it, Launch Services assigns the
// foreground desktop's identity to unbundled GUI tools started by agents.
// Workers and forks inherit --require but must not initialize AppKit.
if (NodeWorkerThreads.isMainThread && process.argv[2] === "--bootstrap-fd") {
  try {
    const { open, load, DataType } = require("ffi-rs") as typeof import("ffi-rs");
    const library = "t3-backend-appkit";
    open({ library, path: "/System/Library/Frameworks/AppKit.framework/AppKit" });
    load({
      library,
      funcName: "NSApplicationLoad",
      retType: DataType.Boolean,
      paramsType: [],
      paramsValue: [],
    });
  } catch {
    // Registration is optional. Keep starting the server if AppKit is unavailable.
  }
}
