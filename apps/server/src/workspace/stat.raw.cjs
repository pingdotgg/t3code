// Synchronous calls run on this worker's own thread, so a stalled mount holds none of libuv's.
const { parentPort, workerData } = require("node:worker_threads");
const { realpathSync, statSync } = require("node:fs");
const { resolve } = require("node:path");
const realPath = (path) => {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
};
let found = null;
try {
  const stat = statSync(workerData);
  found = {
    type: stat.isDirectory() ? "Directory" : stat.isFile() ? "File" : "Unknown",
    size: stat.size,
    realPath: realPath(workerData),
  };
} catch {}
// oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
parentPort.postMessage(found);
