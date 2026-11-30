import { randomUUID } from "node:crypto";

export async function pair(origin, output) {
  const credential = output.match(/^pairingUrl: .*#token=(\S+)$/m)?.[1];
  if (!credential) throw new Error("server did not offer a pairing credential");
  const response = await fetch(origin + "/oauth/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: credential,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    }),
  });
  const token = (await response.json()).access_token;
  if (!response.ok || typeof token !== "string") throw new Error(`pairing failed (HTTP ${response.status})`);
  return token;
}

export function rpcWorkload(socket, nextId) {
  const pending = new Map();
  const samples = new Map();
  let visit;
  function record(tag, elapsed) {
    if (!samples.has(tag)) samples.set(tag, []);
    samples.get(tag).push(elapsed);
  }

  function rpc(tag, payload) {
    const id = nextId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout waiting for ${tag}`));
      }, 30_000);
      const start = performance.now();
      pending.set(id, (exit) => {
        clearTimeout(timer);
        if (exit._tag !== "Success") {
          reject(new Error(`${tag} failed: ${JSON.stringify(exit)}`));
          return;
        }
        record(tag, performance.now() - start);
        resolve();
      });
      socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
  }

  function receive(frame) {
    if (frame._tag === "Exit") {
      const id = String(frame.requestId);
      pending.get(id)?.(frame.exit);
      pending.delete(id);
    }
    if (frame._tag !== "Chunk" || !visit) return;
    for (const item of frame.values) {
      if (item.event?.type === "thread.visit-recorded" && item.event.threadId === visit.threadId &&
          item.event.payload.lastVisitedAt === visit.stamp) {
        visit.sequence = item.sequence;
      }
      if (item.kind === "thread.updated" && item.thread.id === visit.threadId) visit.shell.add(item.sequence);
      if (visit.shell.has(visit.sequence)) {
        record("visit-to-both-streams", performance.now() - visit.start);
        visit.resolve();
        visit = undefined;
        return;
      }
    }
  }

  async function run(origin, workspace, threads) {
    const { environmentId } = await (await fetch(origin + "/.well-known/t3/environment")).json();
    const terminal = { threadId: threads[0], terminalId: "term-1" };
    await rpc("terminal.open", { ...terminal, cwd: workspace });
    for (let i = 0; i < 120; i++) {
      const threadId = threads[i % threads.length];
      const stamp = new Date().toISOString();
      let timer;
      const delivered = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error("missing matching shell and thread events")), 30_000);
        visit = { threadId, stamp, shell: new Set(), resolve, start: performance.now() };
      });
      try {
        await Promise.all([delivered, rpc("orchestration.dispatchCommand", {
          type: "thread.visit", threadId, commandId: randomUUID(), visitedAt: stamp, opened: true,
        })]);
      } finally {
        clearTimeout(timer);
        visit = undefined;
      }
      await rpc("terminal.write", { ...terminal, data: "x" });
      await rpc("server.reportClientActivity", {
        environmentId, clientId: "perf", clientKind: "web", visible: true, focused: true,
        recentlyInteracted: true, appState: "active", scopes: [{ type: "provider-status" }],
        ttlMs: 45000, observedAt: stamp,
      });
      await rpc("vcs.listRefs", { cwd: workspace, limit: 100 });
      await rpc("review.getDiffPreview", {
        cwd: workspace, ignoreWhitespace: true, sourceKind: "branch-range", trackedOnly: true, metadataOnly: true,
      });
    }
    for (const [method, values] of samples) {
      if (method === "terminal.open") continue;
      values.sort((a, b) => a - b);
      const quantile = (p) => values[Math.ceil(values.length * p) - 1];
      console.log(JSON.stringify({ method, count: values.length, p50Ms: quantile(0.5), p99Ms: quantile(0.99) }));
    }
  }
  return { receive, run };
}
