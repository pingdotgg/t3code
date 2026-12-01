import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { NodesSession, readNodes } from "../panel/session.mjs";

const browser = crypto.randomUUID();
const desktop = crypto.randomUUID();
const id = crypto.randomUUID();
const bridge = { url: "http://127.0.0.1:1234", token: "fixture" };

function setup(t, read) {
  const sent = [];
  let now = 123;
  const ws = {
    readyState: 1,
    send: (data) => sent.push(JSON.parse(data)),
    close() {
      this.readyState = 3;
    },
  };
  const relay = new NodesSession({ connect: () => ws, read, now: () => now });
  t.after(() => relay.detach());
  relay.attach(browser, bridge);
  const s = relay.session;
  const receive = (msg) => relay.receive(s, JSON.stringify(msg));
  const ready = async () => {
    await receive({ type: "hello", id: desktop });
    NodeAssert.deepEqual(sent.pop(), { type: "offer", browser });
    await receive({ type: "ready" });
  };
  return {
    relay,
    ws,
    sent,
    ready,
    receive,
    expire: () => {
      now += 8001;
    },
  };
}

NodeTest.test(
  "fixed Nodes read projects only display fields and sanitizes upstream denial",
  async (t) => {
    let denied = false;
    t.mock.method(globalThis, "fetch", async (url, opts) => {
      NodeAssert.equal(url.href, bridge.url + "/api/send");
      NodeAssert.equal(opts.redirect, "error");
      const q = JSON.parse(opts.body);
      NodeAssert.equal(q.method, "GET");
      NodeAssert.equal(q.url, "https://gateway.orbit/api/v1/nodes");
      return Response.json({
        status: denied ? 403 : 200,
        body: JSON.stringify({
          data: [
            { name: "sample", status: "active", agent: { state: "online" }, private: "omitted" },
            { name: "other", status: "offline" },
          ],
        }),
      });
    });
    NodeAssert.deepEqual(await readNodes(bridge), [
      { name: "sample", state: "online" },
      { name: "other", state: "offline" },
    ]);
    denied = true;
    await NodeAssert.rejects(readNodes(bridge), /^Error: denied$/);
  },
);

NodeTest.test(
  "only a confirmed, typed read receives a result; MCP status has a receipt without rows",
  async (t) => {
    let calls = 0;
    const { relay, ready, sent, receive } = setup(t, async () => {
      calls++;
      return [];
    });
    await NodeAssert.rejects(receive({ type: "read", id }));
    await ready();
    await NodeAssert.rejects(receive({ type: "read", id, url: "https://example.test" }));
    await receive({ type: "read", id });
    NodeAssert.equal(calls, 1);
    NodeAssert.deepEqual(sent.pop(), { type: "result", id, rows: [] });
    NodeAssert.deepEqual(Object.keys(relay.status().receipt).sort(), ["count", "digest", "id"]);
  },
);

for (const reason of ["detach", "socket loss", "expired lease"]) {
  NodeTest.test(reason + " discards a pending late result", async (t) => {
    const pending = Promise.withResolvers();
    const { relay, ws, ready, sent, receive, expire } = setup(t, () => pending.promise);
    await ready();
    const response = receive({ type: "read", id });
    if (reason === "detach") relay.detach();
    if (reason === "socket loss") ws.onclose();
    if (reason === "expired lease") expire();
    pending.resolve([{ name: "sample", state: "online" }]);
    await response;
    NodeAssert.equal(relay.status().state, "detached");
    NodeAssert.equal(
      sent.some((msg) => msg.type === "result"),
      false,
    );
  });
}

NodeTest.test("a live renderer cannot renew an unresponsive native desktop's lease", async (t) => {
  const health = Promise.withResolvers();
  let requests = 0;
  t.mock.method(globalThis, "fetch", (url, opts) => {
    NodeAssert.equal(url.href, bridge.url + "/health");
    NodeAssert.equal(opts.headers.Authorization, "Bearer fixture");
    requests++;
    return health.promise;
  });
  const { relay, ready, sent, receive, expire } = setup(t, () => []);
  await ready();
  const firstPing = receive({ type: "ping" });
  await receive({ type: "ping" });
  NodeAssert.equal(requests, 1);
  NodeAssert.equal(
    sent.some((m) => m.type === "pong"),
    false,
  );
  expire();
  health.resolve(new Response(null, { status: 200 }));
  await firstPing;
  NodeAssert.equal(relay.status().state, "detached");
  NodeAssert.equal(
    sent.some((m) => m.type === "pong"),
    false,
  );
});
