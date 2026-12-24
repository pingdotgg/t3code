// oxlint-disable unicorn/require-post-message-target-origin -- Worker thread messages have no target origin.
// Mirrors PortScanner's Effect fd walk with synchronous reads, so a walk costs one thread instead
// of an Effect and a libuv job per descriptor. Keep both walks' order and budget rules identical.
const { parentPort } = require("node:worker_threads");
const NodeFS = require("node:fs");

// Keep these in step with PortScanner's hidesProcess; any other failed read may hide an owner.
const GONE = new Set(["ENOENT", "ESRCH", "EACCES", "EPERM", "ENAMETOOLONG"]);
const SOCKET_LINK = /^socket:\[(\d+)\]$/;

parentPort.on("message", ({ pids, inodes, budget }) => {
  const owners = new Map();
  let failed = false;
  for (const pid of pids) {
    if (owners.size === inodes.size || budget <= 0) break;
    let fds;
    try {
      fds = NodeFS.readdirSync(`/proc/${pid}/fd`);
    } catch (error) {
      failed ||= !GONE.has(error.code);
      continue;
    }
    const walked = fds.length > budget ? fds.slice(0, budget) : fds;
    budget -= walked.length;
    const matched = [];
    for (const fd of walked) {
      let link;
      try {
        link = NodeFS.readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch (error) {
        failed ||= !GONE.has(error.code);
        continue;
      }
      const inode = SOCKET_LINK.exec(link)?.[1];
      if (inodes.has(inode) && !owners.has(inode)) matched.push(inode);
    }
    if (matched.length === 0) continue;
    let processName = null;
    try {
      processName = NodeFS.readFileSync(`/proc/${pid}/comm`, "utf8").trim() || null;
    } catch {}
    for (const inode of matched) owners.set(inode, { pid: Number(pid), processName });
  }
  parentPort.postMessage({ owners: [...owners], budget, failed });
});
