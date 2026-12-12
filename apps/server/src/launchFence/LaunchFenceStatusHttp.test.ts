import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId, EnvironmentHttpApi } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as RestartGuard from "../dispatchPair/RestartGuard.ts";
import * as LaunchFence from "./LaunchFence.ts";
import * as LaunchFenceStatusHttp from "./LaunchFenceStatusHttp.ts";

class FenceTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.launchFence) {}

const readAt = "2026-12-10T12:00:00.000Z";
const record = {
  v: 1,
  account: "scratch",
  id: "maintenance",
  operator: "operator",
  reason: "upgrade",
  closed_at: "2026-12-10T11:00:00Z",
  expires_at: "2026-12-10T13:00:00Z",
};
const fenceFile = JSON.stringify({ ...record, token_sha256: "private-digest" });
const idle = {
  workingThreads: 0,
  runningParts: 0,
  queuedRuns: 0,
  owedWakes: 0,
  scheduledTasksDue: 0,
  pullRequestWatches: 0,
  heldRuns: 0,
  unreadable: false,
};

const layerAuth = AuthHttp.layerAuthenticatedAuth.pipe(
  Layer.provide(
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({
      authenticateHttpRequest: ({ headers }) =>
        headers.authorization === undefined
          ? Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({}))
          : Effect.succeed({
              sessionId: AuthSessionId.make("test-session"),
              subject: "test",
              method: "bearer-access-token",
              scopes:
                headers.authorization === "Bearer operator"
                  ? ["diagnostics:read"]
                  : ["orchestration:read"],
            }),
    }),
  ),
);

const fixture = Effect.fnUntraced(function* (
  work: Effect.Effect<RestartGuard.ProtectedWork> = Effect.succeed(idle),
  enforced = true,
) {
  const clock = yield* Clock.Clock;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fence-status-" });
  const file = path.join(dir, "scratch.json");
  const routes = HttpApiBuilder.layer(FenceTestApi).pipe(
    Layer.provide(LaunchFenceStatusHttp.layer),
    Layer.provide(layerAuth),
    Layer.provide(LaunchFence.layer),
    Layer.provide(
      Layer.succeed(RestartGuard.RestartGuard, { ...RestartGuard.idle, protectedWork: work }),
    ),
    Layer.provide(
      Layer.succeed(HostProcess.Environment, {
        DP_FENCE_DIR: dir,
        DP_FENCE_ACCOUNT: "scratch",
        T3CODE_LAUNCH_FENCE_ENFORCE: String(enforced),
      }),
    ),
    Layer.provideMerge(Layer.succeed(Clock.Clock, clock)),
    Layer.provide(HttpServer.layerServices),
  );
  const { handler } = yield* Effect.acquireRelease(
    Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
    (web) => Effect.promise(() => web.dispose()),
  );
  const request = (init: RequestInit = { headers: { authorization: "Bearer operator" } }) =>
    Effect.promise(() => handler(new Request("http://localhost/api/launch-fence", init)));
  const read = Effect.gen(function* () {
    const response = yield* request();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return yield* Effect.promise(() => response.json());
  });
  yield* TestClock.setTime(Date.parse(readAt));
  return { dir, file, fs, request, read };
});

it.layer(NodeServices.layer)("GET /api/launch-fence", (it) => {
  it.effect(
    "reports a closed quiet fence, then a renewed hold and changed counts, then release",
    () =>
      Effect.gen(function* () {
        let work = idle;
        const { dir, file, fs, read } = yield* fixture(Effect.sync(() => work));
        const location = { dir, account: "scratch" };
        yield* fs.writeFileString(file, fenceFile);
        const closed = {
          readAt,
          enforced: true,
          location,
          hold: { state: "closed", record },
          protectedWork: { ...idle, quiet: true },
          okToUpdate: true,
        };
        assert.deepStrictEqual(yield* read, closed);
        assert.equal(yield* fs.readFileString(file), fenceFile);

        const renewedAt = "2026-12-10T12:15:00.000Z";
        const renewed = { ...record, renewed_at: renewedAt, expires_at: "2026-12-10T14:00:00Z" };
        work = {
          workingThreads: 1,
          runningParts: 2,
          queuedRuns: 3,
          owedWakes: 4,
          scheduledTasksDue: 5,
          pullRequestWatches: 6,
          heldRuns: 7,
          unreadable: false,
        };
        yield* fs.writeFileString(
          file,
          JSON.stringify({ ...renewed, token_sha256: "private-digest" }),
        );
        yield* TestClock.setTime(Date.parse(renewedAt));
        assert.deepStrictEqual(yield* read, {
          ...closed,
          readAt: renewedAt,
          hold: { state: "closed", record: renewed },
          protectedWork: { ...work, quiet: false },
          okToUpdate: false,
        });

        yield* fs.remove(file);
        work = idle;
        assert.deepStrictEqual(yield* read, {
          ...closed,
          readAt: renewedAt,
          hold: null,
          okToUpdate: false,
        });
        assert.isFalse(yield* fs.exists(file));
      }),
  );

  it.effect("keeps overlapping reads independent when the first completes last", () =>
    Effect.gen(function* () {
      const firstRead = yield* Deferred.make<void>();
      const resumeFirst = yield* Deferred.make<void>();
      let calls = 0;
      const { file, fs, read } = yield* fixture(
        Effect.gen(function* () {
          if (++calls === 1) {
            yield* Deferred.succeed(firstRead, undefined);
            yield* Deferred.await(resumeFirst);
            return { ...idle, owedWakes: 1 };
          }
          return idle;
        }),
      );
      yield* fs.writeFileString(file, fenceFile);
      const first = yield* read.pipe(Effect.forkChild);
      yield* Deferred.await(firstRead);
      const nextReadAt = "2026-12-10T12:01:00.000Z";
      yield* TestClock.setTime(Date.parse(nextReadAt));
      assert.include(yield* read, { readAt: nextReadAt, okToUpdate: true });
      yield* Deferred.succeed(resumeFirst, undefined);
      const earlier = yield* Fiber.join(first);
      assert.deepInclude(earlier, {
        readAt,
        okToUpdate: false,
        protectedWork: { ...idle, owedWakes: 1, quiet: false },
      });
    }),
  );

  it.effect.each([
    "workingThreads",
    "runningParts",
    "queuedRuns",
    "owedWakes",
    "scheduledTasksDue",
    "pullRequestWatches",
    "heldRuns",
  ] as const)("withholds update authorization when only %s is owed", (field) =>
    Effect.gen(function* () {
      const busy = { ...idle, [field]: 1 };
      const { file, fs, read } = yield* fixture(Effect.succeed(busy));
      yield* fs.writeFileString(file, fenceFile);
      assert.deepInclude(yield* read, {
        okToUpdate: false,
        protectedWork: { ...busy, quiet: false },
      });
    }),
  );

  it.effect.each([
    { text: "", reason: "the file is empty" },
    { text: "{", reason: "the file is not valid JSON" },
    {
      text: JSON.stringify({ ...record, account: "other", token_sha256: "private-digest" }),
      reason: "the file belongs to another account",
    },
    {
      text: JSON.stringify({ ...record, v: 2, token_sha256: "private-digest" }),
      reason: "the file was written by a newer version",
    },
    {
      text: JSON.stringify({ ...record, expires_at: "invalid", token_sha256: "private-digest" }),
      reason: "the file is not a valid fence record",
    },
    {
      text: JSON.stringify({ ...record, expires_at: undefined, token_sha256: "private-digest" }),
      reason: "the file is not a valid fence record",
    },
    { text: null, reason: "the file cannot be read" },
  ])("blocks launches and updates for an unreadable record ($reason)", ({ text, reason }) =>
    Effect.gen(function* () {
      const { file, fs, read } = yield* fixture();
      if (text === null) {
        yield* fs.makeDirectory(file);
      } else {
        yield* fs.writeFileString(file, text);
      }
      assert.deepInclude(yield* read, {
        okToUpdate: false,
        hold: { state: "unreadable", reason },
        protectedWork: { ...idle, quiet: false },
      });
    }),
  );

  it.effect("reports unreadable protected work with a readable closed fence", () =>
    Effect.gen(function* () {
      const unreadable = { ...idle, unreadable: true };
      const { file, fs, read } = yield* fixture(Effect.succeed(unreadable));
      yield* fs.writeFileString(file, fenceFile);
      assert.deepInclude(yield* read, {
        okToUpdate: false,
        hold: { state: "closed", record },
        protectedWork: { ...unreadable, quiet: false },
      });
    }),
  );

  it.effect.each([
    { time: "2026-12-10T12:59:59.999Z", state: "closed", okToUpdate: true },
    { time: "2026-12-10T13:00:00.000Z", state: "stale", okToUpdate: false },
    { time: "2026-12-10T13:00:00.001Z", state: "stale", okToUpdate: false },
  ])("reports a $state hold at $time even with enforcement off", ({ time, state, okToUpdate }) =>
    Effect.gen(function* () {
      const { file, fs, read } = yield* fixture(Effect.succeed(idle), false);
      yield* fs.writeFileString(file, fenceFile);
      yield* TestClock.setTime(Date.parse(time));
      assert.deepInclude(yield* read, {
        readAt: time,
        okToUpdate,
        enforced: false,
        hold: { state, record },
        protectedWork: { ...idle, quiet: true },
      });
    }),
  );

  it.effect.each([
    { label: "an unauthenticated read", init: {}, expected: 401 },
    {
      label: "a session without the diagnostics scope",
      init: { headers: { authorization: "Bearer narrow" } },
      expected: 403,
    },
    {
      label: "a write method",
      init: { method: "POST", headers: { authorization: "Bearer operator" } },
      expected: 404,
    },
  ])("rejects $label before checking protected work", ({ init, expected }) =>
    Effect.gen(function* () {
      let reads = 0;
      const { request } = yield* fixture(
        Effect.sync(() => {
          reads++;
          return idle;
        }),
      );
      const response = yield* request(init);
      assert.equal(response.status, expected);
      if (expected === 403) {
        const body = yield* Effect.promise(() => response.json());
        assert.include(body, {
          code: "insufficient_scope",
          requiredPermission: "diagnostics:read",
        });
      }
      assert.equal(reads, 0);
    }),
  );
});
