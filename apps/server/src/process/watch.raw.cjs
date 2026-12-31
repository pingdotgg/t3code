const { parentPort } = require("node:worker_threads");
const { watch } = require("node:fs");
const watches = new Map();
// oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
const post = (message) => parentPort.postMessage(message);
const fail = (id, error) => {
  watches.delete(id);
  post({
    type: "error",
    id,
    error: { message: String(error && error.message), code: error && error.code },
  });
};
// Windows repeats an event ~40k times a second once a watched folder is deleted. Repeats merge
// until the server has taken the last batch, so they cannot flood its thread.
const flush = (id) => {
  const entry = watches.get(id);
  if (entry === undefined || entry.sending || entry.pending.size === 0) return;
  entry.sending = true;
  post({ type: "events", id, events: [...entry.pending.values()] });
  entry.pending.clear();
};
parentPort.on("message", ({ type, id, path, recursive }) => {
  if (type === "close") {
    watches.get(id)?.watcher.close();
    watches.delete(id);
    post({ type: "close", id });
    return;
  }
  if (type === "taken") {
    const entry = watches.get(id);
    if (entry !== undefined) entry.sending = false;
    flush(id);
    return;
  }
  try {
    const pending = new Map();
    const watcher = watch(path, { recursive }, (event, filename) => {
      pending.set(`${event}:${filename}`, { event, filename });
      flush(id);
    });
    watcher.on("error", (error) => fail(id, error));
    watches.set(id, { watcher, pending, sending: false });
    post({ type: "ready", id });
  } catch (error) {
    fail(id, error);
  }
});
