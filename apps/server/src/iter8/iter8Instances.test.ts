// @effect-diagnostics nodeBuiltinImport:off - these fixtures exercise Unix and loopback HTTP sockets.
import * as NodeHttp from "node:http";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { discoverIter8Homes, pageServedBy, probeIter8Service } from "./iter8Instances.ts";

const tempHome = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-i8-" });
  const addHome = (label: string) =>
    Effect.gen(function* () {
      const directory = path.join(home, label);
      yield* fs.makeDirectory(directory);
      yield* fs.writeFileString(path.join(directory, "iter8.db"), "");
      return directory;
    });
  return { fs, path, home, addHome };
});

it.effect("discovers two homes with distinct stable ids and their directory names", () =>
  Effect.gen(function* () {
    const { home, addHome, fs, path } = yield* tempHome();
    const primary = yield* addHome(".iter8");
    const development = yield* addHome(".iter8-dev");
    yield* addHome("unrelated");
    yield* fs.makeDirectory(path.join(home, ".iter8-empty"));
    yield* fs.makeDirectory(path.join(home, ".iter8-directory", "iter8.db"), { recursive: true });
    yield* fs.writeFileString(path.join(home, ".iter8-file"), "");
    const input = { home, iter8Home: undefined };
    const instances = yield* discoverIter8Homes(input);
    expect(instances.map(({ label, home, dbPath }) => ({ label, home, dbPath }))).toEqual([
      { label: ".iter8", home: primary, dbPath: path.join(primary, "iter8.db") },
      { label: ".iter8-dev", home: development, dbPath: path.join(development, "iter8.db") },
    ]);
    const ids = instances.map(({ id }) => id);
    expect(new Set(ids).size).toBe(2);
    expect(ids).toEqual([
      expect.stringMatching(/^[\da-f]{8,32}$/),
      expect.stringMatching(/^[\da-f]{8,32}$/),
    ]);
    const sameLabel = yield* addHome("other");
    yield* fs.rename(development, path.join(sameLabel, ".iter8-dev"));
    const moved = yield* discoverIter8Homes({
      home,
      iter8Home: path.join(sameLabel, ".iter8-dev"),
    });
    expect(moved.map(({ id }) => id)).not.toContain(ids[1]);
    yield* fs.rename(path.join(sameLabel, ".iter8-dev"), development);
    expect(yield* discoverIter8Homes(input)).toEqual(instances);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("discovery puts the explicit home first and deduplicates resolved aliases", () =>
  Effect.gen(function* () {
    const { home, addHome, fs, path } = yield* tempHome();
    yield* addHome(".iter8");
    const development = yield* addHome(".iter8-dev");
    const baseline = yield* discoverIter8Homes({ home, iter8Home: "" });
    yield* fs.symlink(development, path.join(home, ".iter8-alias"));
    const override = path.join(home, ".iter8-alias");
    const explicit = yield* discoverIter8Homes({ home, iter8Home: `${override}/../.iter8-alias` });
    expect(explicit.map(({ id }) => id)).toStrictEqual([baseline[1]?.id, baseline[0]?.id]);
    expect(explicit.map(({ home }) => home)).toStrictEqual([
      development,
      path.join(home, ".iter8"),
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("includes the default and override when the stores have yet to appear", () =>
  Effect.gen(function* () {
    const { home, path } = yield* tempHome();
    const missing = path.join(home, "future");
    const instances = yield* discoverIter8Homes({
      home: missing,
      iter8Home: path.join(home, "custom"),
    });
    expect(instances.map(({ label, dbPath }) => [label, dbPath])).toEqual([
      ["custom", path.join(home, "custom", "iter8.db")],
      [".iter8", path.join(missing, ".iter8", "iter8.db")],
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const listen = (socketPath: string | undefined, handler: NodeHttp.RequestListener) =>
  Effect.acquireRelease(
    Effect.callback<NodeHttp.Server, Error>((resume) => {
      const server = NodeHttp.createServer(handler);
      const ready = () => resume(Effect.succeed(server));
      server.once("error", (error) => resume(Effect.fail(error)));
      if (socketPath === undefined) server.listen(0, "127.0.0.1", ready);
      else server.listen(socketPath, ready);
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
        server.closeAllConnections();
      }),
  );

const instanceFixture = Effect.fnUntraced(function* () {
  const { fs, path, home } = yield* tempHome();
  return {
    fs,
    socketPath: path.join(home, "control.sock"),
    instance: {
      id: "local",
      label: path.basename(home),
      home,
      dbPath: path.join(home, "iter8.db"),
    },
  };
});

it.live.each(["missing", "refused"])("reports no write readiness when the socket is %s", (state) =>
  Effect.gen(function* () {
    const { fs, socketPath, instance } = yield* instanceFixture();
    if (state === "refused") yield* fs.writeFileString(socketPath, "");
    expect(yield* probeIter8Service(instance)).toBeNull();
  }).pipe(Effect.provide(NodeServices.layer)),
);

const serviceReply = { pool: [3990, 3991, 3992, 3993], machineId: "machine-a" };

it.live("probes the Unix socket using the status request and retains only service identity", () =>
  Effect.gen(function* () {
    const { socketPath, instance } = yield* instanceFixture();
    const requests: Array<unknown> = [];
    yield* listen(socketPath, (request, response) => {
      let body = "";
      request.setEncoding("utf8").on("data", (chunk: string) => {
        body += chunk;
      });
      request.once("end", () => {
        requests.push([request.method, request.url, request.headers["content-type"], body]);
        response.end(JSON.stringify({ ...serviceReply, owners: [] }));
      });
    });
    expect(yield* probeIter8Service(instance)).toStrictEqual(serviceReply);
    expect(requests).toEqual([
      ["POST", "/status", "application/json", '{"identities":[],"owner":null}'],
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([
  [300, JSON.stringify(serviceReply)],
  [404, JSON.stringify(serviceReply)],
  [503, JSON.stringify(serviceReply)],
  [200, "not JSON"],
  [200, '{"pool":[3990,3991,3992,3993]}'],
  [200, '{"pool":[3990,3993],"machineId":""}'],
  [200, '{"pool":[0,3993],"machineId":"machine-a"}'],
  [200, '{"pool":[3990,65536],"machineId":"machine-a"}'],
  [200, '{"pool":3990,"machineId":"machine-a"}'],
  [200, '{"pool":["3990"],"machineId":"machine-a"}'],
] as const)("treats unusable status response %s %s as unavailable", ([code, body]) =>
  Effect.gen(function* () {
    const { socketPath, instance } = yield* instanceFixture();
    yield* listen(socketPath, (_request, response) => response.writeHead(code).end(body));
    expect(yield* probeIter8Service(instance)).toBeNull();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([[[3990]], [[]]] as const)("reads a status reply with pool %j", ([pool]) =>
  Effect.gen(function* () {
    const { socketPath, instance } = yield* instanceFixture();
    yield* listen(socketPath, (_request, response) =>
      response.end(JSON.stringify({ pool, machineId: "machine-a" })),
    );
    expect(yield* probeIter8Service(instance)).toStrictEqual({ pool, machineId: "machine-a" });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("times out a connected status probe at five seconds", () =>
  Effect.gen(function* () {
    const { socketPath, instance } = yield* instanceFixture();
    const arrived = Promise.withResolvers<void>();
    yield* listen(socketPath, () => arrived.resolve());
    const probe = yield* Effect.forkChild(probeIter8Service(instance));
    yield* Effect.promise(() => arrived.promise);
    yield* TestClock.adjust("4999 millis");
    expect(probe.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 millis");
    expect(yield* Fiber.join(probe)).toBeNull();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([
  {
    label: "accepts matching identities",
    code: 200,
    answer: { machineId: "machine-a", pageId: "pg1" },
    served: true,
  },
  {
    label: "rejects a different machine",
    code: 200,
    answer: { machineId: "machine-b", pageId: "pg1" },
    served: false,
  },
  {
    label: "rejects a different page",
    code: 200,
    answer: { machineId: "machine-a", pageId: "pg2" },
    served: false,
  },
  {
    label: "rejects a response without a page",
    code: 200,
    answer: { machineId: "machine-a" },
    served: false,
  },
  {
    label: "rejects matching identities on a non-success response",
    code: 403,
    answer: { machineId: "machine-a", pageId: "pg1" },
    served: false,
  },
])("$label", ({ code, answer, served }) =>
  Effect.gen(function* () {
    const requests: Array<unknown> = [];
    const server = yield* listen(undefined, (request, response) => {
      const { host, origin, ["x-iter8-token"]: token } = request.headers;
      requests.push([request.method, request.url, host, origin, token]);
      response.writeHead(code).end(JSON.stringify(answer));
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP address");
    const { port } = address;
    const target = { pageId: "pg1", port, token: "page-token" };
    const pools = [
      { pool: [port], served },
      { pool: [port + 1, port, port + 2, port - 1], served },
      { pool: [port - 1, port + 1], served: false },
      { pool: [], served: false },
    ] as const;
    for (const { pool, served: expectedServed } of pools) {
      expect(yield* pageServedBy({ ...target, status: { machineId: "machine-a", pool } })).toBe(
        expectedServed,
      );
    }
    const expected = [
      "GET",
      "/__iter8/whoami",
      `pg1.localhost:${port}`,
      `http://pg1.localhost:${port}`,
      "page-token",
    ];
    expect(requests).toEqual([expected, expected]);
  }),
);
