// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- tests a server that runs without packages.
// Run with: node --test deploy/homelab/sandbox-provisioner/server.test.ts
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type * as NodeNet from "node:net";
import * as NodeTest from "node:test";

import {
  createProvisionerServer,
  type DockerResult,
  type Options,
  type Runner,
  userVolumeName,
} from "./server.ts";

const SECRET = "sbxsec_test";
const NOW = 1_800_000_000;
const CALLBACK = "https://cloud.example.com/v1/sandboxes/sbx-1/callback";
const API_KEY = "sk-ant-very-secret";
const OK: DockerResult = { ok: true, stderr: "" };
const failure = (stderr: string): DockerResult => ({ ok: false, stderr });

const createBody = (changes: object = {}) => ({
  action: "create",
  instanceId: "sbx-1",
  orgId: "org_1",
  orgSlug: "acme",
  templateSlug: "node",
  requestedByUserId: "user_a",
  label: "Fix the login",
  repoUrl: "https://github.com/acme/web",
  branch: "feat/login",
  config: { image: "node:26", cpuLimit: 1.5, memoryLimitMb: 2048 },
  callbackUrl: CALLBACK,
  ...changes,
});
const stopBody = { action: "stop", instanceId: "sbx-1", externalId: null, orgId: "org_1" };

interface EnvFile {
  readonly path: string;
  readonly mode: number;
  readonly text: string;
}

/** What Docker does instead, or undefined for what it always does. */
type Respond = (...call: Parameters<Runner>) => Promise<DockerResult | undefined>;

/** A Docker that remembers containers and images by name, behind a real HTTP server. */
const setup = async (
  t: NodeTest.TestContext,
  { respond, ...options }: Partial<Options> & { readonly respond?: Respond } = {},
) => {
  const calls: Array<ReadonlyArray<string>> = [];
  const containers = new Set<string>();
  const images = new Set(["node:26"]);
  const envFiles: Array<EnvFile> = [];
  const logs: Array<string> = [];
  const reports: Array<{ url: string; headers: Headers; body: string }> = [];

  const runner: Runner = async (args, runOptions) => {
    calls.push(args);
    if (args[0] === "run") {
      const path = args.find((arg) => arg.startsWith("--env-file="))!.slice("--env-file=".length);
      envFiles.push({
        path,
        mode: NodeFS.statSync(path).mode & 0o777,
        text: NodeFS.readFileSync(path, "utf8"),
      });
      containers.add(args.find((arg) => arg.startsWith("--name="))!.slice("--name=".length));
    }
    const name = args.at(-1)!;
    const answered = await respond?.(args, runOptions);
    if (answered) return answered;
    if (args[0] === "container") {
      return containers.has(name) ? OK : failure(`Error: No such container: ${name}`);
    }
    if (args[0] === "image") return images.has(name) ? OK : failure("No such image");
    if (args[0] === "pull") images.add(name);
    if (args[0] === "rm") containers.delete(name);
    return OK;
  };

  const server = createProvisionerServer({
    secret: SECRET,
    runner,
    fetch: async (url, init) => {
      reports.push({
        url: String(url),
        headers: new Headers(init?.headers),
        body: String(init?.body),
      });
      return new Response(null, { status: 204 });
    },
    log: (message) => logs.push(message),
    now: () => NOW * 1_000 + 999,
    callbackRetryDelaysMs: [0, 0],
    ...options,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;

  const post = async (body: string, headers: Record<string, string>) => {
    const response = await fetch(origin, { method: "POST", body, headers });
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  };
  const send = (payload: object) => {
    const body = JSON.stringify(payload);
    return post(body, signed(body));
  };
  const runs = () => calls.filter(([command]) => command === "run");
  return { origin, post, send, calls, runs, containers, envFiles, logs, reports };
};

/** Signs as `signWebhook` of apps/cloud does, apart from the code under test. */
const signed = (body: string, { secret = SECRET, timestamp = NOW } = {}) => ({
  "x-cabricode-timestamp": String(timestamp),
  "x-cabricode-signature-256": `sha256=${NodeCrypto.createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`,
});

NodeTest.test("only requests that were signed just now with the secret get through", async (t) => {
  const { post, calls, origin } = await setup(t);
  const body = JSON.stringify(stopBody);
  const good = signed(body);

  const refused: Array<[string, string, Record<string, string>]> = [
    ["wrong secret", body, signed(body, { secret: "sbxsec_other" })],
    ["tampered body", body.replace("sbx-1", "sbx-2"), good],
    ["expired", body, signed(body, { timestamp: NOW - 301 })],
    ["from the future", body, signed(body, { timestamp: NOW + 310 })],
    ["moved timestamp", body, { ...good, "x-cabricode-timestamp": String(NOW - 1) }],
    ["no headers", body, {}],
    ["no signature", body, { "x-cabricode-timestamp": good["x-cabricode-timestamp"] }],
    ["no timestamp", body, { "x-cabricode-signature-256": good["x-cabricode-signature-256"] }],
    ["short signature", body, { ...good, "x-cabricode-signature-256": "sha256=00" }],
  ];
  for (const [name, sent, headers] of refused) {
    NodeAssert.equal((await post(sent, headers)).status, 401, name);
  }
  NodeAssert.deepEqual(calls, []);

  const edge = signed(body, { timestamp: NOW - 290 });
  NodeAssert.equal((await post(body, edge)).status, 404);

  const health = await fetch(`${origin}/health`);
  NodeAssert.deepEqual([health.status, await health.json()], [200, { ok: true }]);
});

NodeTest.test("a body over 256 KiB is refused, however it is signed", async (t) => {
  const { send, calls } = await setup(t);
  const { status } = await send(createBody({ padding: "x".repeat(256 * 1_024) }));
  NodeAssert.equal(status, 413);
  NodeAssert.deepEqual(calls, []);
});

NodeTest.test("create runs a hardened container and answers what CabriCode reads", async (t) => {
  const { send, runs, reports } = await setup(t, { network: "cabricode-sandboxes" });
  const { status, json } = await send(createBody());
  NodeAssert.equal(status, 200);
  NodeAssert.deepEqual(json, { externalId: "cabricode-sbx-sbx-1", status: "running" });

  const [run] = runs();
  NodeAssert.ok(run);
  for (const flag of [
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "--pids-limit=256",
    "--memory=2048m",
    "--cpus=1.5",
    "--network=cabricode-sandboxes",
    "--label=cabricode.sandbox.instance_id=sbx-1",
    "--label=cabricode.sandbox.org_id=org_1",
    "--label=cabricode.sandbox.user_id=user_a",
  ]) {
    NodeAssert.ok(run.includes(flag), flag);
  }
  NodeAssert.equal(run.at(-1), "node:26");
  NodeAssert.ok(!run.some((arg) => /privileged|docker\.sock|--mount|--cap-add/.test(arg)));
  // The answer said that it runs, so there is nothing to report.
  NodeAssert.deepEqual(reports, []);
});

NodeTest.test(
  "the sizes of CabriCode's templates, cpuCores and memoryGb, are limits too",
  async (t) => {
    const { send, runs } = await setup(t, { defaultImage: "node:26" });
    await send(createBody({ config: { cpuCores: 4, memoryGb: 1.5 } }));
    await send(createBody({ instanceId: "sbx-2", config: {} }));
    const limits = runs().map((run) => run.filter((arg) => /^--(?:cpus|memory)=/.test(arg)));
    NodeAssert.deepEqual(limits, [
      ["--memory=1536m", "--cpus=4"],
      ["--memory=4096m", "--cpus=2"],
    ]);
  },
);

NodeTest.test("each person has a home volume of their own in each org", async (t) => {
  const { send, runs, envFiles } = await setup(t);
  await send(createBody());
  await send(createBody({ instanceId: "sbx-2" }));
  await send(createBody({ instanceId: "sbx-3", requestedByUserId: "user_b" }));
  await send(createBody({ instanceId: "sbx-4", orgId: "org_2" }));
  await send(
    createBody({ instanceId: "sbx-5", config: { image: "node:26", persistentUserVolume: false } }),
  );
  const volumes = runs().map((run) => run.filter((arg) => arg.startsWith("--volume")));
  const [first, again, otherUser, otherOrg, none] = volumes;
  NodeAssert.match(first![0]!, /^--volume=cabricode-sbx-user-[0-9a-f]{16}:\/home\/sandbox$/);
  NodeAssert.equal(first![0], `--volume=${userVolumeName("org_1", "user_a")}:/home/sandbox`);
  NodeAssert.deepEqual(again, first);
  NodeAssert.equal(new Set([first![0], otherUser![0], otherOrg![0]]).size, 3);
  NodeAssert.deepEqual(none, []);
  NodeAssert.match(envFiles[0]!.text, /^HOME=\/home\/sandbox$/m);
  NodeAssert.doesNotMatch(envFiles[4]!.text, /^HOME=/m);
});

NodeTest.test("credentials reach Docker in a private file that is gone afterwards", async (t) => {
  const { send, calls, envFiles, logs } = await setup(t);
  const config = { image: "node:26", envDefaults: { CI: "1", ANTHROPIC_API_KEY: "default" } };
  const { json } = await send(
    createBody({ config, providerEnv: { ANTHROPIC_API_KEY: API_KEY, WITH_EQUALS: "a=b #c" } }),
  );
  const [file] = envFiles;
  NodeAssert.ok(file);
  NodeAssert.equal(file.mode, 0o600);
  NodeAssert.deepEqual(file.text.trimEnd().split("\n").toSorted(), [
    `ANTHROPIC_API_KEY=${API_KEY}`,
    "CABRICODE_SANDBOX_BRANCH=feat/login",
    "CABRICODE_SANDBOX_INSTANCE_ID=sbx-1",
    "CABRICODE_SANDBOX_LABEL=Fix the login",
    "CABRICODE_SANDBOX_REPO_URL=https://github.com/acme/web",
    "CI=1",
    "HOME=/home/sandbox",
    "WITH_EQUALS=a=b #c",
  ]);
  NodeAssert.ok(!NodeFS.existsSync(file.path));
  NodeAssert.ok(!JSON.stringify([calls, logs, json]).includes(API_KEY));
});

NodeTest.test(
  "the file is gone when docker run fails, and so is what Docker left behind",
  async (t) => {
    const { send, envFiles, containers, logs } = await setup(t, {
      respond: async (args) => (args[0] === "run" ? failure("network not found") : undefined),
    });
    const { status, json } = await send(createBody({ providerEnv: { OPENAI_API_KEY: API_KEY } }));
    // 502 and 504 would say that the sandbox may run.
    NodeAssert.equal(status, 500);
    NodeAssert.ok(!NodeFS.existsSync(envFiles[0]!.path));
    NodeAssert.equal(containers.size, 0);
    NodeAssert.ok(!JSON.stringify([logs, json]).includes(API_KEY));
  },
);

NodeTest.test("names and values that could take over the container are refused", async (t) => {
  const { send, runs, envFiles, logs } = await setup(t);
  const taken =
    "PATH HOME LD_PRELOAD LD_LIBRARY_PATH NODE_OPTIONS DOCKER_HOST BASH_ENV PYTHONPATH GIT_SSH_COMMAND CABRICODE_SANDBOX_REPO_URL lower 1ABC A __proto__";
  for (const name of [...taken.split(" "), "A B", "A=B", "A\nPATH"]) {
    const body = JSON.parse(
      `{"providerEnv":{${JSON.stringify(name)}:${JSON.stringify(API_KEY)}}}`,
    ) as object;
    const { status } = await send(createBody(body));
    NodeAssert.equal(status, 400, JSON.stringify(name));
  }
  for (const value of [`x\nLD_PRELOAD=/tmp/x.so`, "x\r", "x\0", 1, null]) {
    const { status } = await send(createBody({ providerEnv: { API_KEY: value } }));
    NodeAssert.equal(status, 400, JSON.stringify(value));
  }
  const envDefaults = { ld_preload: "/tmp/x.so" };
  const { status } = await send(createBody({ config: { image: "node:26", envDefaults } }));
  NodeAssert.equal(status, 400);
  NodeAssert.deepEqual([runs(), envFiles], [[], []]);
  NodeAssert.ok(!logs.join().includes(API_KEY));
});

NodeTest.test("a template can keep credentials out", async (t) => {
  const { send, envFiles } = await setup(t);
  const config = { image: "node:26", injectRequesterCredentials: false };
  const { status } = await send(createBody({ config, providerEnv: { OPENAI_API_KEY: API_KEY } }));
  NodeAssert.equal(status, 200);
  NodeAssert.ok(!envFiles[0]!.text.includes(API_KEY));
});

NodeTest.test("nothing unexpected reaches the command line", async (t) => {
  const { send, calls } = await setup(t);
  const config = { image: "node:26" };
  for (const changes of [
    { instanceId: "../x" },
    { instanceId: "--privileged" },
    { orgId: "org 1" },
    { requestedByUserId: undefined },
    { label: "two\nlines" },
    { config: undefined },
    { config: {} },
    { config: { image: "--privileged" } },
    { config: { image: "node:26 --privileged" } },
    { config: { image: "node;id" } },
    { config: { ...config, cpuLimit: 0 } },
    { config: { ...config, cpuCores: "4" } },
    { config: { ...config, memoryLimitMb: -1 } },
    { config: { ...config, persistentUserVolume: "false" } },
    { repoUrl: "file:///etc" },
    { repoUrl: "https://token@github.com/acme/web" },
    { repoUrl: "--upload-pack=id" },
    { branch: "--upload-pack=id" },
    { branch: "a..b" },
    { branch: "$(id)" },
    { callbackUrl: "http://cloud.example.com/" },
    { action: "exec" },
  ]) {
    NodeAssert.equal((await send(createBody(changes))).status, 400, JSON.stringify(changes));
  }
  NodeAssert.deepEqual(calls, []);

  const image = `ghcr.io:443/acme/sand_box:v1.2@sha256:${"a".repeat(64)}`;
  const { status } = await send(createBody({ repoUrl: null, branch: null, config: { image } }));
  NodeAssert.equal(status, 200);
  for (const network of ["host", "container:x", "--privileged"]) {
    NodeAssert.throws(() => createProvisionerServer({ secret: SECRET, network }));
  }
  NodeAssert.throws(() => createProvisionerServer({ secret: "" }));
});

NodeTest.test("the same create again leaves the running container alone", async (t) => {
  const { send, runs, containers } = await setup(t);
  const first = await send(createBody());
  NodeAssert.deepEqual(await send(createBody()), first);
  NodeAssert.equal(runs().length, 1);
  NodeAssert.equal(containers.size, 1);
});

NodeTest.test("stop removes the container, keeps the volume, and is 404 afterwards", async (t) => {
  const { send, calls, containers } = await setup(t);
  await send(createBody());
  calls.length = 0;
  // Another container's name has no effect.
  const stopped = await send({ ...stopBody, externalId: "postgres" });
  NodeAssert.deepEqual(stopped, { status: 200, json: { stopped: true } });
  NodeAssert.equal(containers.size, 0);
  NodeAssert.equal((await send(stopBody)).status, 404);
  NodeAssert.deepEqual(
    calls.filter(([command]) => command !== "container"),
    [["rm", "-f", "cabricode-sbx-sbx-1"]],
  );
});

NodeTest.test("a replayed create starts nothing once the sandbox was stopped", async (t) => {
  let seconds = NOW;
  const { send, post, runs, containers } = await setup(t, { now: () => seconds * 1_000 });
  const body = JSON.stringify(createBody());
  // From a clock that is ahead, so that it is good for longest.
  const headers = signed(body, { timestamp: NOW + 300 });
  NodeAssert.equal((await post(body, headers)).status, 200);
  await send(stopBody);
  for (const later of [0, 301, 600]) {
    seconds = NOW + later;
    NodeAssert.equal((await post(body, headers)).status, 409, `after ${later} seconds`);
  }
  seconds = NOW + 601;
  NodeAssert.equal((await post(body, headers)).status, 401);

  // One that arrives after its stop is late, and another sandbox is none of that.
  seconds = NOW;
  NodeAssert.equal((await send({ ...stopBody, instanceId: "sbx-2" })).status, 404);
  NodeAssert.equal((await send(createBody({ instanceId: "sbx-2" }))).status, 409);
  NodeAssert.equal(containers.size, 0);
  NodeAssert.equal((await send(createBody({ instanceId: "sbx-3" }))).status, 200);
  NodeAssert.equal(runs().length, 2);
});

NodeTest.test("a replayed create does not retry a start that failed", async (t) => {
  let isBroken = true;
  const { send, runs, containers } = await setup(t, {
    respond: async (args) => (args[0] === "run" && isBroken ? failure("no space") : undefined),
  });
  NodeAssert.equal((await send(createBody())).status, 500);
  isBroken = false;
  NodeAssert.equal((await send(createBody())).status, 409);
  NodeAssert.deepEqual([runs().length, containers.size], [1, 0]);
});

NodeTest.test("with SANDBOX_ORG_ID, only that org's requests are served", async (t) => {
  const { send, calls, containers } = await setup(t, { orgId: "org_1" });
  NodeAssert.equal((await send(createBody())).status, 200);
  calls.length = 0;
  for (const orgId of ["org_2", "ORG_1", "", undefined]) {
    NodeAssert.equal((await send({ ...stopBody, orgId })).status, 403, `stop for ${orgId}`);
    const create = createBody({ instanceId: "sbx-2", orgId });
    NodeAssert.equal((await send(create)).status, 403, `create for ${orgId}`);
  }
  NodeAssert.deepEqual([calls, containers.size], [[], 1]);
  NodeAssert.equal((await send(stopBody)).status, 200);
  NodeAssert.throws(() => createProvisionerServer({ secret: SECRET, orgId: "org 1" }));
});

NodeTest.test("an outage of Docker is not taken for a sandbox that is gone", async (t) => {
  const { send } = await setup(t, {
    respond: async () => failure("Cannot connect to the Docker daemon"),
  });
  NodeAssert.equal((await send(stopBody)).status, 500);
});

NodeTest.test("a slow start answers provisioning, and a signed callback follows", async (t) => {
  const pulled = Promise.withResolvers<DockerResult>();
  const reported = Promise.withResolvers<{ url: string; headers: Headers; body: string }>();
  const { send, runs } = await setup(t, {
    answerAfterMs: 0,
    respond: async (args) => (args[0] === "pull" ? pulled.promise : undefined),
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      reported.resolve({ url: String(url), headers, body: String(init?.body) });
      return new Response(null, { status: 204 });
    },
  });
  const created = await send(createBody({ config: { image: "node:27" } }));
  NodeAssert.deepEqual(created.json, {
    externalId: "cabricode-sbx-sbx-1",
    status: "provisioning",
  });
  NodeAssert.deepEqual(runs(), []);

  pulled.resolve(OK);
  const { url, headers, body } = await reported.promise;
  NodeAssert.equal(runs().length, 1);
  NodeAssert.equal(url, CALLBACK);
  NodeAssert.deepEqual(JSON.parse(body), {
    instanceId: "sbx-1",
    externalId: "cabricode-sbx-sbx-1",
    status: "running",
  });
  const expected = signed(body);
  NodeAssert.equal(headers.get("x-cabricode-timestamp"), expected["x-cabricode-timestamp"]);
  NodeAssert.equal(headers.get("x-cabricode-signature-256"), expected["x-cabricode-signature-256"]);
});

NodeTest.test("a failed start is reported, and again until someone hears it", async (t) => {
  const pulled = Promise.withResolvers<DockerResult>();
  const heard = Promise.withResolvers<string>();
  const answers = [0, 503, 204];
  const { send, logs } = await setup(t, {
    answerAfterMs: 0,
    respond: async (args) => (args[0] === "pull" ? pulled.promise : undefined),
    fetch: async (_url, init) => {
      const status = answers.shift();
      if (!status) throw new TypeError("fetch failed");
      if (status === 204) heard.resolve(String(init?.body));
      return new Response(null, { status });
    },
  });
  await send(createBody({ config: { image: "node:27" } }));
  pulled.resolve(failure("denied: registry.internal"));
  NodeAssert.deepEqual(JSON.parse(await heard.promise), {
    instanceId: "sbx-1",
    externalId: "cabricode-sbx-sbx-1",
    status: "failed",
    errorMessage: "The sandbox's image could not be pulled.",
  });
  NodeAssert.ok(logs.some((line) => line.includes("denied: registry.internal")));
});

NodeTest.test("a sandbox that CabriCode has given up is removed", async (t) => {
  const ran = Promise.withResolvers<undefined>();
  const removed = Promise.withResolvers<string | undefined>();
  const { send } = await setup(t, {
    answerAfterMs: 0,
    respond: async (args) => {
      if (args[0] === "rm") removed.resolve(args.at(-1));
      return args[0] === "run" ? ran.promise : undefined;
    },
    fetch: async () => new Response(null, { status: 409 }),
  });
  NodeAssert.equal((await send(createBody())).json["status"], "provisioning");
  ran.resolve(undefined);
  NodeAssert.equal(await removed.promise, "cabricode-sbx-sbx-1");
});

NodeTest.test("a stop during the pull ends it, and nothing runs later", async (t) => {
  const { send, runs, reports, containers } = await setup(t, {
    answerAfterMs: 0,
    respond: async (args, { signal }) => {
      if (args[0] !== "pull") return undefined;
      await new Promise((resolve) => {
        if (signal!.aborted) resolve(undefined);
        signal!.addEventListener("abort", resolve);
      });
      return failure("aborted");
    },
  });
  await send(createBody({ config: { image: "node:27" } }));
  NodeAssert.deepEqual(await send(stopBody), { status: 200, json: { stopped: true } });
  NodeAssert.equal((await send(stopBody)).status, 404);
  NodeAssert.deepEqual([runs(), reports, containers.size], [[], [], 0]);
});
