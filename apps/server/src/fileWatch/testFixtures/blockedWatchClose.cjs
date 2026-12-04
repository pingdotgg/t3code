// Preloaded with `node -r` so every thread of the child process, workers included, runs it.
// libuv blocks the thread that closes a macOS directory watch while fseventsd rebuilds the stream.
// This blocks the closing thread the same way, until the main thread proves it is running by
// creating the gate file.
const NodeFS = require("node:fs");
const NodeModule = require("node:module");
const { isMainThread } = require("node:worker_threads");

const gate = process.env.WATCH_CLOSE_GATE;
const log = process.env.WATCH_CLOSE_LOG;
// Only a thread that stays blocked reaches this; a free main thread opens the gate at once.
const CEILING_MS = 1500;

const watch = NodeFS.watch;
NodeFS.watch = (...args) => {
  const watcher = watch(...args);
  const close = watcher.close.bind(watcher);
  watcher.close = () => {
    const cell = new Int32Array(new SharedArrayBuffer(4));
    let open = NodeFS.existsSync(gate);
    for (let waited = 0; !open && waited < CEILING_MS; waited += 5) {
      Atomics.wait(cell, 0, 0, 5);
      open = NodeFS.existsSync(gate);
    }
    NodeFS.appendFileSync(
      log,
      `${JSON.stringify({ thread: isMainThread ? "main" : "worker", open })}\n`,
    );
    close();
  };
  return watcher;
};
NodeModule.syncBuiltinESMExports();
