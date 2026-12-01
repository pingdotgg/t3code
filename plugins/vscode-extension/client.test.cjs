const assert = require("node:assert/strict");
const test = require("node:test");
const { listThreads, pair, pairingTarget, readTranscript, threadUrl } = require("./client.cjs");

test("pairs to the destination and requests only read access", async () => {
  const trace = [];
  const session = await pair(
    "https://app.t3.codes/pair?host=https%3A%2F%2Fdemo.example#token=pair",
    async (url, init) => {
      trace.push([url.href, init]);
      return Response.json(
        url.pathname === "/oauth/token"
          ? { token_type: "Bearer", access_token: "session" }
          : { environmentId: "remote" },
      );
    },
  );

  assert.deepEqual(session, {
    origin: "https://demo.example",
    environmentId: "remote",
    token: "session",
  });
  assert.equal(trace[0][0], "https://demo.example/oauth/token");
  assert.equal(trace[0][1].body.get("scope"), "orchestration:read");
  assert.equal(trace[0][1].body.get("subject_token"), "pair");
  assert.equal(trace[0][1].redirect, "error");
  assert.equal(trace[1][0], "https://demo.example/.well-known/t3/environment");
});

test("rejects insecure remote addresses and embedded credentials", () => {
  assert.throws(() => pairingTarget("http://demo.example/#token=pair"), /HTTPS or local/);
  assert.throws(
    () => pairingTarget("https://user:password@demo.example/#token=pair"),
    /HTTPS or local/,
  );
  assert.deepEqual(pairingTarget("http://127.0.0.1:3773/#token=pair"), {
    origin: "http://127.0.0.1:3773",
    credential: "pair",
  });
});

test("lists the paired environment's threads and reads the selected conversation", async () => {
  const session = { origin: "https://demo.example", environmentId: "remote", token: "session" };
  const request = async (url, init) => {
    assert.equal(init.headers.Authorization, "Bearer session");
    assert.equal(init.headers["x-t3-orchestration-protocol"], "2");
    assert.equal(url.origin, session.origin);
    if (url.pathname.endsWith("/shell")) {
      return Response.json({
        projects: [{ id: "project", title: "Project" }],
        threads: [{ id: "thread", projectId: "project", title: "Thread", status: "idle" }],
      });
    }
    assert.equal(url.pathname, "/api/orchestration/threads/thread/transcript");
    return Response.json({
      title: "Thread",
      items: [
        { item: { type: "user_message", text: "Question" } },
        { item: { type: "reasoning", text: "Hidden" } },
        { item: { type: "assistant_message", text: "Answer" } },
      ],
    });
  };

  const [thread] = await listThreads(session, request);
  assert.deepEqual(thread, { id: "thread", title: "Thread", project: "Project", status: "idle" });
  assert.equal(
    await readTranscript(session, thread, request),
    "Thread\n\nYou\n\nQuestion\n\nAssistant\n\nAnswer",
  );
  assert.equal(threadUrl(session, thread), "https://demo.example/remote/thread");
});
