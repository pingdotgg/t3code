// oxlint-disable unicorn/require-post-message-target-origin -- Worker thread messages have no target origin.
// Mirrors PortScanner's Effect fd walk with synchronous reads, so a walk costs one thread instead
// of an Effect and a libuv job per descriptor. Keep both walks' order and budget rules identical.
const { parentPort } = require("node:worker_threads");
const NodeFS = require("node:fs");

const SOCKET_LINK = /^socket:\[(\d+)\]$/;

parentPort.on("message", ({ id, pids, inodes, budget }) => {
  const wanted = new Set(inodes);
  const found = new Set();
  const owners = [];
  for (const pid of pids) {
    if (found.size === wanted.size || budget <= 0) break;
    let fds;
    try {
      fds = NodeFS.readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    const walked = fds.length > budget ? fds.slice(0, budget) : fds;
    budget -= walked.length;
    const matched = [];
    for (const fd of walked) {
      let link;
      try {
        link = NodeFS.readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        continue;
      }
      const inode = SOCKET_LINK.exec(link)?.[1];
      if (inode !== undefined && wanted.has(inode) && !found.has(inode)) {
        found.add(inode);
        matched.push(inode);
      }
    }
    if (matched.length === 0) continue;
    let processName = null;
    try {
      processName = NodeFS.readFileSync(`/proc/${pid}/comm`, "utf8").trim() || null;
    } catch {}
    for (const inode of matched) owners.push([inode, Number(pid), processName]);
  }
  parentPort.postMessage({ id, owners, budget });
});
