import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as References from "effect/References";
import { Command } from "effect/cli";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { makeCli } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";

const status = {
  okToUpdate: true,
  readAt: "2026-12-10T12:00:00.000Z",
  enforced: true,
  location: { dir: "/server/state/dp/fence", account: "scratch" },
  hold: {
    state: "closed",
    record: {
      v: 1,
      account: "scratch",
      id: "maintenance",
      operator: "operator",
      reason: "upgrade",
      closed_at: "2026-12-10T11:00:00Z",
      expires_at: "2026-12-10T13:00:00Z",
    },
  },
  protectedWork: {
    workingThreads: 0,
    runningParts: 0,
    queuedRuns: 0,
    owedWakes: 0,
    scheduledTasksDue: 0,
    pullRequestWatches: 0,
    heldRuns: 0,
    unreadable: false,
    quiet: true,
  },
} as const;

const busy = {
  ...status,
  okToUpdate: false,
  protectedWork: { ...status.protectedWork, queuedRuns: 1, quiet: false },
};

const run = Effect.fnUntraced(
  function* (
    fetch: typeof globalThis.fetch,
    options?: {
      readonly runtime?: "live" | "missing" | "dead" | "malformed" | "missing-database";
      readonly json?: boolean;
      readonly waiting?: Promise<void>;
      readonly abandonedImport?: boolean;
    },
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fence-cli-" });
    const baseDir = path.join(root, "profile");
    const stateDir = path.join(baseDir, "userdata");
    const runtimePath = path.join(stateDir, "server-runtime.json");
    const runtime = options?.runtime ?? "live";
    if (runtime === "live") {
      yield* Effect.void.pipe(
        Effect.provide(
          EnvironmentAuth.layerRuntime.pipe(
            Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
          ),
        ),
        Effect.provideService(References.MinimumLogLevel, "Warning"),
      );
    }
    if (runtime === "malformed") {
      yield* fs.makeDirectory(path.dirname(runtimePath), { recursive: true });
      yield* fs.writeFileString(runtimePath, "{");
    } else if (runtime !== "missing") {
      const state = yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      });
      yield* persistServerRuntimeState({
        path: runtimePath,
        state: { ...state, pid: runtime === "dead" ? 4_194_305 : state.pid },
      });
    }
    const before = runtime === "missing" ? null : yield* fs.readFileString(runtimePath);
    const importPath = path.join(stateDir, ".v2-import-a1b2c3");
    const snapshotPath = path.join(importPath, "snapshot.sqlite");
    if (options?.abandonedImport) {
      yield* fs.makeDirectory(importPath);
      yield* fs.writeFileString(snapshotPath, "snapshot contents");
    }
    const previous = process.exitCode;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        process.exitCode = previous;
      }),
    );
    process.exitCode = undefined;

    const command = Command.runWith(makeCli({ cloudEnabled: false }), { version: "0.0.0" })([
      "fence",
      "status",
      "--base-dir",
      baseDir,
      ...(options?.json === false ? [] : ["--json"]),
    ]).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
    );
    if (options?.waiting === undefined) {
      yield* command;
    } else {
      const waiting = options.waiting;
      const fiber = yield* command.pipe(Effect.forkChild);
      yield* Effect.raceFirst(
        Effect.promise(() => waiting),
        Fiber.join(fiber),
      );
      yield* TestClock.adjust("30 seconds");
      yield* Fiber.join(fiber);
    }

    if (before === null) {
      assert.isFalse(yield* fs.exists(baseDir));
    } else {
      assert.equal(yield* fs.readFileString(runtimePath), before);
    }
    if (runtime === "missing-database") {
      assert.deepStrictEqual(yield* fs.readDirectory(stateDir), ["server-runtime.json"]);
    }
    if (options?.abandonedImport) {
      assert.isTrue(yield* fs.exists(snapshotPath));
      assert.equal(yield* fs.readFileString(snapshotPath), "snapshot contents");
    }
    return {
      exit: Number(process.exitCode ?? 0),
      output: (yield* TestConsole.logLines).join("\n"),
      errors: (yield* TestConsole.errorLines).join("\n"),
    };
  },
  Effect.provide(Layer.fresh(TestConsole.layer)),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 fence status",
  (it) => {
    it.effect.each([
      { label: "valid closed quiet", body: status, exit: 0 },
      {
        label: "valid closed quiet without enforcement",
        body: { ...status, enforced: false },
        exit: 0,
      },
      { label: "valid closed busy", body: busy, exit: 1 },
      { label: "open quiet", body: { ...status, okToUpdate: false, hold: null }, exit: 1 },
      {
        label: "open quiet without enforcement",
        body: { ...status, enforced: false, okToUpdate: false, hold: null },
        exit: 1,
      },
      {
        label: "stale quiet",
        body: { ...status, okToUpdate: false, hold: { ...status.hold, state: "stale" } },
        exit: 1,
      },
      {
        label: "unreadable fence",
        body: {
          ...status,
          okToUpdate: false,
          hold: { state: "unreadable", reason: "the file cannot be read" },
          protectedWork: { ...status.protectedWork, quiet: false },
        },
        exit: 1,
      },
      {
        label: "unreadable work",
        body: {
          ...status,
          okToUpdate: false,
          protectedWork: { ...status.protectedWork, unreadable: true, quiet: false },
        },
        exit: 1,
      },
    ])("returns $exit and prints the server's $label status as JSON", ({ body, exit }) =>
      Effect.gen(function* () {
        const requests: Array<{
          method: string | undefined;
          url: string;
          authorization: string | null;
        }> = [];
        const result = yield* run(async (input, init) => {
          requests.push({
            method: init?.method,
            url: String(input),
            authorization: new Headers(init?.headers).get("authorization"),
          });
          return Response.json(body);
        });
        assert.equal(result.exit, exit);
        assert.deepStrictEqual(JSON.parse(result.output), body);
        assert.equal(result.errors, "");
        assert.equal(requests.length, 1);
        assert.include(requests[0], {
          method: "GET",
          url: "http://127.0.0.1:3773/api/launch-fence",
        });
        assert.match(requests[0]?.authorization ?? "", /^Bearer \S+$/);
      }),
    );

    it.effect("prints a readable status without --json and keeps the busy exit code", () =>
      Effect.gen(function* () {
        const result = yield* run(async () => Response.json(busy), { json: false });
        assert.equal(result.exit, 1);
        assert.include(result.output, "Launch fence is closed");
        assert.include(result.output.split("\n"), "New launches blocked: yes");
        assert.include(result.output, "scratch");
        assert.include(result.output, "Queued runs: 1");
        assert.include(result.output, "Update allowed: no");
        assert.equal(result.errors, "");
      }),
    );

    it.effect.each([
      { label: "an open fence", hold: null, blocked: "no", quiet: true },
      {
        label: "a stale fence",
        hold: { ...status.hold, state: "stale" },
        blocked: "yes",
        quiet: true,
      },
      {
        label: "an unreadable fence",
        hold: { state: "unreadable", reason: "the file cannot be read" },
        blocked: "yes",
        quiet: false,
      },
    ])(
      "reports whether launches are blocked for $label without --json",
      ({ hold, blocked, quiet }) =>
        Effect.gen(function* () {
          const result = yield* run(
            async () =>
              Response.json({
                ...status,
                hold,
                okToUpdate: false,
                protectedWork: { ...status.protectedWork, quiet },
              }),
            { json: false },
          );
          assert.equal(result.exit, 1);
          assert.include(result.output.split("\n"), `New launches blocked: ${blocked}`);
        }),
    );

    it.effect.each(["missing", "dead", "malformed", "missing-database"] as const)(
      "exits 2 for a %s runtime record without contacting a server or rewriting its profile",
      (runtime) =>
        Effect.gen(function* () {
          let requests = 0;
          const result = yield* run(
            async () => {
              requests++;
              return Response.json(status);
            },
            { runtime },
          );
          assert.equal(requests, 0);
          assert.deepStrictEqual(result, {
            exit: 2,
            output: "",
            errors: "Could not read launch fence status from the running RuCode server.",
          });
        }),
    );

    it.effect.each([
      {
        label: "connection refusal while preserving database files",
        fetch: () =>
          Promise.reject(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } })),
        abandonedImport: true,
      },
      {
        label: "an older server without the route",
        fetch: async () => new Response(null, { status: 404 }),
      },
      {
        label: "a malformed status response",
        fetch: async () => Response.json({ okToUpdate: true }),
      },
    ])(
      "exits 2 on $label without falling back to a local fence read",
      ({ fetch, abandonedImport = false }) =>
        Effect.gen(function* () {
          let requests = 0;
          const result = yield* run(
            () => {
              requests++;
              return fetch();
            },
            { abandonedImport },
          );
          assert.equal(requests, 1);
          assert.deepStrictEqual(result, {
            exit: 2,
            output: "",
            errors: "Could not read launch fence status from the running RuCode server.",
          });
        }),
    );

    it.effect("exits 2 if the server never sends a response", () =>
      Effect.gen(function* () {
        const sent = Promise.withResolvers<void>();
        let aborted = false;
        const result = yield* run(
          (_input, init) => {
            sent.resolve();
            return new Promise((_, reject) => {
              init?.signal?.addEventListener(
                "abort",
                () => {
                  aborted = true;
                  reject(init.signal?.reason);
                },
                { once: true },
              );
            });
          },
          { waiting: sent.promise },
        );
        assert.equal(result.exit, 2);
        assert.equal(result.output, "");
        assert.isTrue(aborted);
      }),
    );
  },
);
