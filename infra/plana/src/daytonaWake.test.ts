import * as Daytona from "@alchemy.run/daytona";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentWakeRpcs, SANDBOX_BOOT_STATUS_PATH } from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Alchemy from "alchemy";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcTest from "effect/rpc/RpcTest";

import { makeDaytonaWakeHandlers, makeSandboxWakeHttpEffect } from "./daytonaWake.ts";
import { verifySandboxBackupToken } from "./sandboxBackup.ts";

class BackupUnavailable extends Schema.TaggedError<BackupUnavailable>()("BackupUnavailable", {}) {}
class FileNotFound extends Schema.TaggedError<FileNotFound>()("FileNotFound", {
  path: Schema.String,
}) {}
class DaytonaUnavailable extends Schema.TaggedError<DaytonaUnavailable>()(
  "DaytonaUnavailable",
  {},
) {}

const FAKE_RUNTIME_CONTEXT = {
  Type: "test",
  id: "test",
  env: {},
  get: () => Effect.undefined,
  set: (key) => Effect.succeed(key),
} as Alchemy.BaseRuntimeContext;
const USER_ID = "user_acme";
const ENVIRONMENT_ID = sandboxEnvironmentIdForUser(USER_ID);
const BASE_DIR = `/var/lib/t3/${ENVIRONMENT_ID}`;
const BACKUP_KEY = Redacted.make("backup-key");

type GetOrCreateInput = Parameters<Daytona.CreateSandboxClient["getOrCreate"]>[1];

const makeDaytona = (options?: { readonly provisioning?: boolean }) => {
  const state = {
    status: "running",
    server: "serving" as "starting" | "serving" | "never",
    getOrCreates: [] as Array<{ name: string; input: GetOrCreateInput }>,
    starts: 0,
    resumes: 0,
    restarts: 0,
    waitedRunning: [] as Array<string>,
    linkFails: false,
    execs: [] as Array<ReadonlyArray<string>>,
    named: new Map<string, string>([
      ["sbx_acme_1", ENVIRONMENT_ID],
      ["sbx_acme_2", ENVIRONMENT_ID],
      ["sbx_other", "env-other"],
    ]),
    found: "running" as string | undefined,
    foundSequence: [] as Array<string | undefined>,
    searchStatuses: new Map<string, string>(),
    searchPageSize: undefined as number | undefined,
    searchCalls: 0,
    findFails: false,
    idleResets: 0,
    bootStatusFile: undefined as string | undefined,
    readTextCalls: [] as Array<string>,
    backups: new Set([`${ENVIRONMENT_ID}/db`, `${ENVIRONMENT_ID}/secrets/key`, "env-other/db"]),
    backupDeleteFails: false,
    deletionPending: false,
    deleted: [] as Array<string>,
    backupDeleteCalls: 0,
  };
  const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "", result: stdout });
  const failed = (stderr: string) => ({ exitCode: 1, stdout: "", stderr, result: stderr });
  const sandbox = {
    sandboxId: "sbx_acme_1",
    startSandbox: () =>
      Effect.sync(() => {
        state.starts += 1;
        state.status = "running";
        return { id: "sbx_acme_1", status: "running" };
      }),
    resumeSandbox: () =>
      Effect.sync(() => {
        state.resumes += 1;
        state.status = "running";
        return { id: "sbx_acme_1", status: "running" };
      }),
    restartSandbox: () =>
      Effect.sync(() => {
        state.restarts += 1;
        state.status = "stopped";
        return { id: "sbx_acme_1", status: "stopping" };
      }),
    resetSandboxIdleTimer: () => Effect.sync(() => void (state.idleResets += 1)),
    files: {
      readText: (path: string) =>
        Effect.gen(function* () {
          expect(yield* Alchemy.RuntimeContext).toBe(FAKE_RUNTIME_CONTEXT);
          state.readTextCalls.push(path);
          if (state.bootStatusFile === undefined) {
            return yield* new FileNotFound({ path });
          }
          return state.bootStatusFile;
        }),
    },
    waitUntilReady: (_check: unknown, opts: { readonly timeout: Duration.Duration }) => {
      if (state.server === "never") {
        return Effect.fail(
          new Daytona.SandboxNotReady({
            check: "command",
            timeout: Duration.format(opts.timeout),
          }),
        );
      }
      return Effect.sync(() => void (state.server = "serving"));
    },
    exec: (command: ReadonlyArray<string>) =>
      Effect.sync(() => {
        state.execs.push(command);
        if (state.server !== "serving") return failed("T3 Code is still starting.");
        if (command[2] === "--grant") {
          return state.linkFails ? failed("T3 Connect refused the link (HTTP 400).") : ok();
        }
        throw new Error(`unexpected exec ${command.join(" ")}`);
      }),
  };
  const client = {
    getOrCreate: (name: string, input: GetOrCreateInput) =>
      Effect.gen(function* () {
        expect(yield* Alchemy.RuntimeContext).toBe(FAKE_RUNTIME_CONTEXT);
        state.getOrCreates.push({ name, input });
        state.status = "running";
        return sandbox;
      }),
    waitUntilRunning: (sandboxId: string) =>
      Effect.gen(function* () {
        expect(yield* Alchemy.RuntimeContext).toBe(FAKE_RUNTIME_CONTEXT);
        state.waitedRunning.push(sandboxId);
        state.status = "running";
        return sandbox;
      }),
    search: (input: { readonly labels: Record<string, string>; readonly cursor?: string }) =>
      Effect.gen(function* () {
        expect(yield* Alchemy.RuntimeContext).toBe(FAKE_RUNTIME_CONTEXT);
        state.searchCalls += 1;
        const all = [...state.named]
          .filter(([, name]) => name === input.labels.name)
          .map(([id, name]) => ({
            id,
            name,
            ...(state.searchStatuses.has(id) ? { status: state.searchStatuses.get(id) } : {}),
          }));
        if (state.searchPageSize === undefined) {
          return { sandboxes: all };
        }
        const offset = input.cursor === undefined ? 0 : Number.parseInt(input.cursor, 10);
        const sandboxes = all.slice(offset, offset + state.searchPageSize);
        const nextOffset = offset + sandboxes.length;
        return {
          sandboxes,
          ...(nextOffset < all.length ? { next_cursor: String(nextOffset) } : {}),
        };
      }),
    find: (name: string) =>
      Effect.gen(function* () {
        expect(yield* Alchemy.RuntimeContext).toBe(FAKE_RUNTIME_CONTEXT);
        if (state.findFails) return yield* new DaytonaUnavailable();
        const status = state.foundSequence.length > 0 ? state.foundSequence.shift() : state.found;
        return name === ENVIRONMENT_ID && status !== undefined ? { status, sandbox } : undefined;
      }),
    delete: (sandboxId: string) =>
      Effect.gen(function* () {
        expect(yield* Alchemy.RuntimeContext).toBe(FAKE_RUNTIME_CONTEXT);
        state.deleted.push(sandboxId);
        if (!state.deletionPending) state.named.delete(sandboxId);
      }),
  } as unknown as Daytona.CreateSandboxClient;

  const handlers = makeDaytonaWakeHandlers({
    client,
    runtimeContext: FAKE_RUNTIME_CONTEXT,
    deleteBackup: (environmentId) =>
      Effect.gen(function* () {
        expect(yield* Alchemy.RuntimeContext).toBe(FAKE_RUNTIME_CONTEXT);
        state.backupDeleteCalls += 1;
        const remainingLive = [...state.named.keys()].filter(
          (id) =>
            state.searchStatuses.get(id) !== "deleted" && state.searchStatuses.get(id) !== "lost",
        );
        expect(remainingLive).toEqual(["sbx_other"]);
        if (state.backupDeleteFails) return yield* new BackupUnavailable();
        for (const key of state.backups) {
          if (key.startsWith(`${environmentId}/`)) state.backups.delete(key);
        }
      }),
    ...(options?.provisioning === false
      ? {}
      : {
          provisioning: {
            relayUrl: "https://relay.example.com",
            env: { T3CODE_RELAY_POLICY: "1" },
            backup: {
              key: BACKUP_KEY,
              getCredentialsUrl: Effect.succeed(
                "https://policy.example.com/v1/sandbox-backup-credentials",
              ),
            },
          },
        }),
  });

  return { state, handlers };
};

describe("daytonaWake", () => {
  it.effect("round-trips EnvironmentWakeRpcs over NDJSON RpcServer <-> RpcClient", () => {
    const { state, handlers } = makeDaytona();
    return Effect.gen(function* () {
      const httpHandler = yield* makeSandboxWakeHttpEffect.pipe(Effect.provide(handlers));
      const inMemoryHttpClient = HttpClient.make((request) =>
        Effect.gen(function* () {
          const body =
            request.body._tag === "Uint8Array" ? new Uint8Array(request.body.body) : undefined;
          const webRequest = new Request(request.url, {
            method: request.method,
            headers: request.headers,
            ...(body === undefined ? {} : { body }),
          });
          const serverResponse = yield* httpHandler.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(webRequest),
            ),
            Effect.scoped,
          );
          return HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(serverResponse));
        }),
      );
      const clientProtocol = RpcClient.layerProtocolHttp({
        url: "https://sandbox-wake.internal/rpc",
      }).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, inMemoryHttpClient)),
        Layer.provide(RpcSerialization.layerNdjson),
      );
      const client = yield* RpcClient.make(EnvironmentWakeRpcs).pipe(
        Effect.provide(clientProtocol),
      );

      yield* client.keepSandboxAwake({ userId: USER_ID });
      expect(state.idleResets).toBe(1);
      yield* client.restartSandbox({ userId: USER_ID });
      expect(state.restarts).toBe(1);
    }).pipe(Effect.scoped);
  });

  it.effect(
    "creates one sandbox with one input, links via t3 connect --grant, and supports concurrent ensures",
    () => {
      const { state, handlers } = makeDaytona();
      return Effect.gen(function* () {
        const rpc = yield* RpcTest.makeClient(EnvironmentWakeRpcs);
        const results = yield* Effect.all(
          [
            rpc.ensureSandbox({
              userId: USER_ID,
              orgId: "org_acme",
              linked: false,
              linkGrant: "grant-1",
            }),
            rpc.ensureSandbox({
              userId: USER_ID,
              orgId: "org_acme",
              linked: false,
              linkGrant: "grant-1",
            }),
          ],
          { concurrency: "unbounded" },
        );
        expect(results).toEqual([
          { status: "starting", environmentId: ENVIRONMENT_ID },
          { status: "starting", environmentId: ENVIRONMENT_ID },
        ]);
        expect(state.getOrCreates).toHaveLength(2);
        expect(state.getOrCreates[1]).toEqual(state.getOrCreates[0]);
        expect(state.getOrCreates[0]).toMatchObject({
          name: ENVIRONMENT_ID,
          input: {
            regionId: "earth",
            persistent: true,
            labels: {
              "plana.org_id": "org_acme",
              "t3.environment_id": ENVIRONMENT_ID,
              "t3.user_id": USER_ID,
            },
            env: {
              T3CODE_ENVIRONMENT_ID: ENVIRONMENT_ID,
              T3CODE_RELAY_URL: "https://relay.example.com",
              T3CODE_RELAY_POLICY: "1",
              PLANA_BACKUP_CREDENTIALS_URL:
                "https://policy.example.com/v1/sandbox-backup-credentials",
            },
          },
        });
        const token = state.getOrCreates[0]!.input!.env!.PLANA_BACKUP_TOKEN!;
        expect(yield* verifySandboxBackupToken(BACKUP_KEY, token)).toBe(ENVIRONMENT_ID);
        expect(state.execs[0]).toEqual([
          "t3",
          "connect",
          "--grant",
          "grant-1",
          "--json",
          "--base-dir",
          BASE_DIR,
        ]);
      }).pipe(Effect.provide(handlers), Effect.scoped);
    },
  );

  it.effect(
    "wakes linked sandboxes with resumeSandbox when paused and startSandbox when stopped",
    () => {
      const { state, handlers } = makeDaytona();
      return Effect.gen(function* () {
        const rpc = yield* RpcTest.makeClient(EnvironmentWakeRpcs);

        state.found = "paused";
        expect(yield* rpc.ensureSandbox({ userId: USER_ID, linked: true })).toEqual({
          status: "ready",
          environmentId: ENVIRONMENT_ID,
        });
        expect(state.resumes).toBe(1);
        expect(state.starts).toBe(0);
        expect(state.getOrCreates).toHaveLength(0);
        expect(state.waitedRunning).toEqual(["sbx_acme_1"]);

        state.found = "stopped";
        expect(yield* rpc.ensureSandbox({ userId: USER_ID, linked: true })).toEqual({
          status: "ready",
          environmentId: ENVIRONMENT_ID,
        });
        expect(state.resumes).toBe(1);
        expect(state.starts).toBe(1);
        expect(state.waitedRunning).toEqual(["sbx_acme_1", "sbx_acme_1"]);

        // Transitional pausing/stopping settles before calling resumeSandbox/startSandbox.
        state.foundSequence = ["pausing", "paused"];
        const pausingFiber = yield* Effect.forkChild(
          rpc.ensureSandbox({ userId: USER_ID, linked: true }),
        );
        yield* TestClock.adjust(Duration.millis(500));
        expect(yield* Fiber.join(pausingFiber)).toEqual({
          status: "ready",
          environmentId: ENVIRONMENT_ID,
        });
        expect(state.resumes).toBe(2);

        state.foundSequence = ["stopping", "stopped"];
        const stoppingFiber = yield* Effect.forkChild(
          rpc.ensureSandbox({ userId: USER_ID, linked: true }),
        );
        yield* TestClock.adjust(Duration.millis(500));
        expect(yield* Fiber.join(stoppingFiber)).toEqual({
          status: "ready",
          environmentId: ENVIRONMENT_ID,
        });
        expect(state.starts).toBe(2);
      }).pipe(Effect.provide(handlers), Effect.scoped);
    },
  );

  it.effect(
    "deleteSandbox ignores terminal deleted/lost rows from Daytona's lagging search index",
    () => {
      const { state, handlers } = makeDaytona();
      return Effect.gen(function* () {
        const rpc = yield* RpcTest.makeClient(EnvironmentWakeRpcs);
        state.named = new Map([
          ["sbx_gone_1", ENVIRONMENT_ID],
          ["sbx_gone_2", ENVIRONMENT_ID],
          ["sbx_other", "env-other"],
        ]);
        state.searchStatuses.set("sbx_gone_1", "deleted");
        state.searchStatuses.set("sbx_gone_2", "lost");
        // Keep the terminal rows in search results (simulating index lag) without blocking backup deletion.
        state.deletionPending = true;
        yield* rpc.deleteSandbox({ userId: USER_ID });
        expect(state.deleted).toEqual([]);
        expect(state.backupDeleteCalls).toBe(1);
      }).pipe(Effect.provide(handlers), Effect.scoped);
    },
  );

  it.effect(
    "deleteSandbox paginates past terminal rows, checks later pages after delete, and stops at the page limit",
    () => {
      const { state, handlers } = makeDaytona();
      return Effect.gen(function* () {
        const rpc = yield* RpcTest.makeClient(EnvironmentWakeRpcs);
        state.searchPageSize = 1;
        state.named = new Map([
          ["sbx_gone_1", ENVIRONMENT_ID],
          ["sbx_live_2", ENVIRONMENT_ID],
          ["sbx_other", "env-other"],
        ]);
        state.searchStatuses.set("sbx_gone_1", "deleted");

        // Page 1 is terminal and page 2 is live; post-delete check still sees page 2 as live.
        state.deletionPending = true;
        const pending = yield* Effect.result(rpc.deleteSandbox({ userId: USER_ID }));
        expect(Result.isFailure(pending) && pending.failure).toMatchObject({
          _tag: "SandboxEnsureRpcError",
          reason: "delete_pending",
        });
        expect(state.deleted).toEqual(["sbx_live_2"]);
        expect(state.backupDeleteCalls).toBe(0);

        // Once the live row disappears on page 2, backups are deleted.
        state.deletionPending = false;
        yield* rpc.deleteSandbox({ userId: USER_ID });
        expect(state.deleted).toEqual(["sbx_live_2", "sbx_live_2"]);
        expect(state.backupDeleteCalls).toBe(1);

        // More than 20 pages stops at the cap and returns delete_pending without deleting backups.
        state.named = new Map([
          ...Array.from({ length: 25 }, (_, i) => [`sbx_gone_${i}`, ENVIRONMENT_ID] as const),
          ["sbx_other", "env-other"],
        ]);
        for (let i = 0; i < 25; i += 1) {
          state.searchStatuses.set(`sbx_gone_${i}`, "deleted");
        }
        state.searchCalls = 0;
        const capped = yield* Effect.result(rpc.deleteSandbox({ userId: USER_ID }));
        expect(Result.isFailure(capped) && capped.failure).toMatchObject({
          _tag: "SandboxEnsureRpcError",
          reason: "delete_pending",
        });
        expect(state.searchCalls).toBe(20);
        expect(state.backupDeleteCalls).toBe(1);
      }).pipe(Effect.provide(handlers), Effect.scoped);
    },
  );

  it.effect("probes boot phase natively via files.readText without spawning a shell", () => {
    const { state, handlers } = makeDaytona();
    return Effect.gen(function* () {
      const rpc = yield* RpcTest.makeClient(EnvironmentWakeRpcs);
      expect(yield* rpc.probeBootPhase({ userId: USER_ID })).toBe(null);
      state.bootStatusFile = JSON.stringify({ phase: "restoring", updatedAtMs: 1234 });
      expect(yield* rpc.probeBootPhase({ userId: USER_ID })).toEqual({
        phase: "restoring",
        updatedAtMs: 1234,
      });
      expect(state.readTextCalls).toEqual([SANDBOX_BOOT_STATUS_PATH, SANDBOX_BOOT_STATUS_PATH]);
      expect(state.execs).toEqual([]);

      state.found = "paused";
      expect(yield* rpc.probeBootPhase({ userId: USER_ID })).toBe(null);
    }).pipe(Effect.provide(handlers), Effect.scoped);
  });

  it.effect("maps link, ensure, restart, and keepAwake failures to SandboxEnsureRpcError", () => {
    const { state, handlers } = makeDaytona();
    return Effect.gen(function* () {
      const rpc = yield* RpcTest.makeClient(EnvironmentWakeRpcs);

      state.server = "never";
      const notReady = yield* Effect.result(
        rpc.ensureSandbox({ userId: USER_ID, orgId: "org_acme", linked: false, linkGrant: "g" }),
      );
      expect(Result.isFailure(notReady) && notReady.failure).toMatchObject({
        _tag: "SandboxEnsureRpcError",
        reason: "link_failed",
      });
      expect(state.execs).toEqual([]);

      state.server = "serving";
      state.linkFails = true;
      const linkErr = yield* Effect.result(
        rpc.ensureSandbox({ userId: USER_ID, orgId: "org_acme", linked: false, linkGrant: "g" }),
      );
      expect(Result.isFailure(linkErr) && linkErr.failure).toMatchObject({
        _tag: "SandboxEnsureRpcError",
        reason: "link_failed",
      });

      state.found = undefined;
      const missingRestart = yield* Effect.result(rpc.restartSandbox({ userId: USER_ID }));
      expect(Result.isFailure(missingRestart) && missingRestart.failure).toMatchObject({
        _tag: "SandboxEnsureRpcError",
        reason: "restart_failed",
      });

      const missingOrg = yield* Effect.result(rpc.ensureSandbox({ userId: USER_ID, linked: true }));
      expect(Result.isFailure(missingOrg) && missingOrg.failure).toMatchObject({
        _tag: "SandboxEnsureRpcError",
        reason: "ensure_failed",
      });
    }).pipe(Effect.provide(handlers), Effect.scoped);
  });

  it.effect("answers unavailable and touches nothing when provisioning is off", () => {
    const { state, handlers } = makeDaytona({ provisioning: false });
    return Effect.gen(function* () {
      const rpc = yield* RpcTest.makeClient(EnvironmentWakeRpcs);
      expect(yield* rpc.ensureSandbox({ userId: USER_ID, linked: true })).toEqual({
        status: "unavailable",
      });
      expect(Result.isFailure(yield* Effect.result(rpc.restartSandbox({ userId: USER_ID })))).toBe(
        true,
      );
      expect(state.getOrCreates).toHaveLength(0);
    }).pipe(Effect.provide(handlers), Effect.scoped);
  });
});
