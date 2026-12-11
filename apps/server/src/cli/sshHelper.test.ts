<<<<<<< HEAD
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
||||||| 163c174803
import { assert, it } from "@effect/vitest";
=======
// @effect-diagnostics nodeBuiltinImport:off - the probe under test speaks raw node:http, so the test serves a real truncated response.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { assert, it } from "@effect/vitest";
>>>>>>> 48308f146c

<<<<<<< HEAD
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { Command } from "effect/cli";

import { keepsRunningServer, sshHelperCommand } from "./sshHelper.ts";
||||||| 163c174803
import { keepsRunningServer } from "./sshHelper.ts";
=======
import { keepsRunningServer, probe } from "./sshHelper.ts";
>>>>>>> 48308f146c

const runtime = (fields: Record<string, unknown>) =>
  JSON.stringify({ version: 1, pid: 42, port: 3773, ...fields });

it("keeps a same-or-newer server and replaces an older or unidentified one", () => {
  assert.isTrue(keepsRunningServer(runtime({ serverVersion: "0.1.6" }), 42, "0.1.6"));
  assert.isTrue(
    keepsRunningServer(runtime({ serverVersion: "0.1.7-nightly.20261102.4080" }), 42, "0.1.6"),
  );
  assert.isFalse(
    keepsRunningServer(runtime({ serverVersion: "0.1.7-nightly.20261102.4080" }), 42, "0.1.7"),
  );
  assert.isFalse(keepsRunningServer(runtime({ serverVersion: "0.1.5" }), 42, "0.1.6"));
  assert.isFalse(keepsRunningServer(runtime({ serverVersion: "0.1.6" }), 7, "0.1.6"));
  assert.isFalse(keepsRunningServer(runtime({}), 42, "0.1.6"));
  assert.isFalse(keepsRunningServer(runtime({ serverVersion: "latest" }), 42, "0.1.6"));
  assert.isFalse(keepsRunningServer("", 42, "0.1.6"));
});

<<<<<<< HEAD
describe("wait-ready", () => {
  const OWN_ID = "11111111-1111-4111-8111-111111111111";
  const FOREIGN_ID = "22222222-2222-4222-8222-222222222222";

  interface Descriptor {
    readonly status?: number;
    readonly body: unknown;
  }

  // Answers the descriptor route like a RuCode server, and `/` like any web server.
  const serve = (respond: (request: number) => Descriptor) =>
    Effect.acquireRelease(
      Effect.callback<{ readonly server: NodeHttp.Server; readonly requests: () => number }>(
        (resume) => {
          let requests = 0;
          const server = NodeHttp.createServer((request, response) => {
            if (request.url !== "/.well-known/t3/environment") {
              response.writeHead(200);
              response.end("ok");
              return;
            }
            const descriptor = respond((requests += 1));
            response.writeHead(descriptor.status ?? 200, { "content-type": "application/json" });
            response.end(JSON.stringify(descriptor.body));
          });
          server.listen(0, "127.0.0.1", () =>
            resume(Effect.succeed({ server, requests: () => requests })),
          );
        },
      ),
      ({ server }) =>
        Effect.callback<void>((resume) => {
          server.close(() => resume(Effect.void));
        }),
    ).pipe(
      Effect.map(({ server, requests }) => {
        const address = server.address();
        if (address === null || typeof address === "string") throw new Error("no port");
        return { port: address.port, requests };
      }),
    );

  const answering = (descriptor: Descriptor) =>
    serve(() => descriptor).pipe(Effect.map(({ port }) => port));

  const closedPort = Effect.callback<number>((resume) => {
    const server = NodeHttp.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        resume(Effect.succeed(typeof address === "object" && address ? address.port : 0)),
      );
    });
  });

  const idFile = (content?: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = NodePath.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-wait-ready-" }),
        "environment-id",
      );
      if (content !== undefined) yield* fs.writeFileString(file, content);
      return file;
    });

  const deadPid = () => {
    const child = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]);
    if (child.pid === undefined) throw new Error("no pid");
    return child.pid;
  };

  // The handler reports through process.exitCode, which is what the launcher reads.
  const waitReady = (args: ReadonlyArray<string | number>) =>
    Effect.suspend(() => {
      const previous = process.exitCode;
      process.exitCode = undefined;
      return Command.runWith(sshHelperCommand, { version: "0.0.0" })([
        "wait-ready",
        ...args.map(String),
      ]).pipe(
        Effect.map(() => Number(process.exitCode ?? 0)),
        Effect.ensuring(
          Effect.sync(() => {
            process.exitCode = previous;
          }),
        ),
      );
    });

  it.live("is ready when the descriptor names the home's environment", () =>
    Effect.gen(function* () {
      const port = yield* answering({ body: { environmentId: OWN_ID } });
      assert.equal(yield* waitReady([port, 5_000, 1_000, yield* idFile(`${OWN_ID}\n`)]), 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("exits 3 when another environment answers on the port", () =>
    Effect.gen(function* () {
      const port = yield* answering({ body: { environmentId: FOREIGN_ID } });
      assert.equal(yield* waitReady([port, 5_000, 1_000, yield* idFile(OWN_ID)]), 3);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("exits 3 when an answering server names no environment", () =>
    Effect.gen(function* () {
      const port = yield* answering({ body: { label: "not RuCode" } });
      assert.equal(yield* waitReady([port, 5_000, 1_000, yield* idFile(OWN_ID)]), 3);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("never accepts a server while the identity file is missing or empty", () =>
    Effect.gen(function* () {
      const port = yield* answering({ body: { environmentId: OWN_ID } });
      assert.equal(yield* waitReady([port, 600, 500, yield* idFile()]), 1);
      assert.equal(yield* waitReady([port, 600, 500, yield* idFile("  \n")]), 1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("re-reads the identity file on each probe and accepts once it appears", () =>
    Effect.gen(function* () {
      const file = yield* idFile();
      const { port, requests } = yield* serve((request) => {
        if (request === 2) NodeFS.writeFileSync(file, `${OWN_ID}\n`);
        return { body: { environmentId: OWN_ID } };
      });
      assert.equal(yield* waitReady([port, 5_000, 1_000, file]), 0);
      assert.equal(requests(), 2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("does not accept a descriptor that answers with a non-2xx status", () =>
    Effect.gen(function* () {
      const port = yield* answering({ status: 503, body: { environmentId: OWN_ID } });
      assert.equal(yield* waitReady([port, 600, 500, yield* idFile(OWN_ID)]), 1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("exits 4 once the given server process has exited", () =>
    Effect.gen(function* () {
      const port = yield* closedPort;
      assert.equal(yield* waitReady([port, 5_000, 500, yield* idFile(OWN_ID), deadPid()]), 4);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps waiting while the given server process is alive", () =>
    Effect.gen(function* () {
      const port = yield* closedPort;
      assert.equal(yield* waitReady([port, 600, 500, yield* idFile(OWN_ID), process.pid]), 2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps the identity-free probe of `/` without the optional arguments", () =>
    Effect.gen(function* () {
      const port = yield* answering({ status: 404, body: {} });
      assert.equal(yield* waitReady([port, 5_000, 1_000]), 0);
      assert.equal(yield* waitReady([yield* closedPort, 600, 500]), 2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
||||||| 163c174803
=======
it("treats a response cut off mid-body as not ready", async () => {
  const server = NodeHttp.createServer((_request, response) => {
    response.writeHead(200);
    response.write("partial", () => response.socket?.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as NodeNet.AddressInfo;
    assert.strictEqual(await probe(port, 500), "not-ready");
  } finally {
    server.close();
  }
>>>>>>> 48308f146c
});
