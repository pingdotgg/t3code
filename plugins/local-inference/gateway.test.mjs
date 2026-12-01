import * as NodeAssert from "node:assert/strict";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as NodeURL from "node:url";
import * as NodeTest from "node:test";

import { createInferenceGateway } from "./gateway.mjs";
import { localBaseUrl } from "./registry.mjs";
import { providerConfig } from "./provider-config.mjs";
import registerLocalInference from "./pi-extension.mjs";

const token = "local-test-token-123";
async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await NodeEvents.once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function json(response, status, body) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

NodeTest.test("discovers a server and repairs its URL while retaining its ID", async (t) => {
  const upstream = () =>
    NodeHttp.createServer((_, response) => json(response, 200, { data: [{ id: "local-model" }] }));
  const first = await listen(t, upstream());
  const second = await listen(t, upstream());
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "inference-test-"));
  t.after(() => NodeFSP.rm(dir, { recursive: true, force: true }));
  const file = NodePath.join(dir, "servers.json");
  const cli = NodeURL.fileURLToPath(new URL("./cli.mjs", import.meta.url));
  const run = NodeUtil.promisify(NodeChildProcess.execFile);
  await run(process.execPath, [cli, "setup", file, "local", `${first}/v1`]);
  await run(process.execPath, [cli, "repair", file, "local", `${second}/v1`]);
  NodeAssert.deepEqual(JSON.parse(await NodeFSP.readFile(file, "utf8")).servers, [
    { id: "local", baseUrl: `${second}/v1` },
  ]);
  const linked = await run(process.execPath, [cli, "link", file, "local", "opencode"]);
  NodeAssert.deepEqual(JSON.parse(linked.stdout).provider["t3-local-local"].models, {
    "local-model": { name: "local-model" },
  });
  NodeAssert.throws(() => localBaseUrl("https://api.openai.com/v1"));
});

NodeTest.test(
  "routes catalogs and background writing locally, and falls back only on availability errors",
  async (t) => {
    let primaryStatus = 503;
    const fallbackBodies = [];
    const primary = await listen(
      t,
      NodeHttp.createServer((request, response) => {
        if (request.url === "/v1/models") return json(response, 200, { data: [{ id: "model" }] });
        json(response, primaryStatus, { error: { message: "Primary error." } });
      }),
    );
    const secondary = await listen(
      t,
      NodeHttp.createServer(async (request, response) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        fallbackBodies.push(JSON.parse(Buffer.concat(chunks)));
        json(response, 200, {
          choices: [{ message: { content: "Written locally" } }],
          usage: {
            prompt_tokens: 15,
            completion_tokens: 4,
            prompt_tokens_details: { cached_tokens: 10 },
          },
        });
      }),
    );
    const base = await listen(
      t,
      createInferenceGateway(
        {
          servers: [
            {
              id: "primary",
              name: "Studio workstation",
              baseUrl: `${primary}/v1`,
              fallback: "backup",
            },
            { id: "backup", baseUrl: `${secondary}/v1`, lowReasoning: true },
          ],
        },
        { token },
      ),
    );
    const authorized = (path, body) =>
      fetch(`${base}${path}`, {
        headers: { authorization: `Bearer ${token}` },
        ...(body && { method: "POST", body: JSON.stringify(body) }),
      });
    NodeAssert.equal((await fetch(`${base}/status`)).status, 401);
    const models = await authorized("/primary/v1/models").then((response) => response.json());
    NodeAssert.equal(models.data[0].owned_by, "Studio workstation");
    const link = providerConfig("pi", {
      id: "primary",
      baseUrl: `${base}/primary/v1`,
      models: models.data,
    });
    const variables = { ...link.environment, T3_LOCAL_INFERENCE_TOKEN: token };
    const previous = Object.fromEntries(
      Object.keys(variables).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, variables);
    try {
      await registerLocalInference({
        registerProvider(provider, config) {
          NodeAssert.equal(provider, "t3-local-primary");
          NodeAssert.deepEqual(config.models, [{ id: "model" }]);
          NodeAssert.equal(config.apiKey, "$T3_LOCAL_INFERENCE_TOKEN");
        },
      });
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    const path = "/primary/background/v1/chat/completions";
    NodeAssert.equal((await authorized(path, { model: "model" })).status, 200);
    NodeAssert.equal(fallbackBodies[0].reasoning_effort, "low");
    NodeAssert.equal(
      (await authorized(path, { model: "model", reasoning_effort: "high" })).status,
      200,
    );
    NodeAssert.equal(fallbackBodies[1].reasoning_effort, "high");
    primaryStatus = 429;
    NodeAssert.equal((await authorized(path, { model: "model" })).status, 429);
    NodeAssert.equal(fallbackBodies.length, 2);
    const statuses = await authorized("/status").then((response) => response.json());
    NodeAssert.deepEqual(statuses.compute[1].cache, {
      reporting: true,
      reports: 2,
      cachedTokens: 20,
    });
    NodeAssert.deepEqual(statuses.compute[0].cache, { reporting: false });
    NodeAssert.deepEqual(
      statuses.recentRequests.map(({ server, status, cachedTokens }) => [
        server,
        status,
        cachedTokens,
      ]),
      [
        ["primary", 429, undefined],
        ["backup", 200, 10],
        ["backup", 200, 10],
      ],
    );
  },
);

NodeTest.test(
  "queues simultaneous requests and stops repetition in the final stream event",
  async (t) => {
    const calls = [];
    let firstStarted;
    const started = new Promise((resolve) => {
      firstStarted = resolve;
    });
    let releaseFirst;
    const hold = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    const upstream = await listen(
      t,
      NodeHttp.createServer(async (_, response) => {
        calls.push("start");
        if (calls.length === 1) {
          firstStarted();
          await hold;
          return json(response, 200, {});
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write('data: {"choices":[]}\n\n');
        const repeat = "Below is the same text again!!! ";
        NodeAssert.equal(repeat.length, 32);
        response.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content: repeat.repeat(3) } }] })}`,
        );
      }),
    );
    const base = await listen(
      t,
      createInferenceGateway({ servers: [{ id: "local", baseUrl: `${upstream}/v1` }] }, { token }),
    );
    const post = () =>
      fetch(`${base}/local/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: '{"model":"a","stream":true}',
      });
    const first = post();
    await started;
    const second = post();
    try {
      const deadline = AbortSignal.timeout(1000);
      while (true) {
        const status = await fetch(`${base}/status`, {
          headers: { authorization: `Bearer ${token}` },
          signal: deadline,
        }).then((response) => response.json());
        if (status.servers[0].queued === 1) break;
      }
      NodeAssert.equal(calls.length, 1);
    } finally {
      releaseFirst();
    }
    NodeAssert.equal((await first).status, 200);
    NodeAssert.match(
      await second.then((response) => response.text()),
      /watchdog stopped repetitive/,
    );
  },
);
