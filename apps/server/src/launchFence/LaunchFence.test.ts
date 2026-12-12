// @effect-diagnostics nodeBuiltinImport:off -- Golden fixture paths are resolved before the test layer starts.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import * as NodePath from "node:path";

import {
  LaunchFence,
  layer,
  make,
  refuseLaunch,
  requireValidClosedFence,
  resolveLocation,
  updateAuthorization,
} from "./LaunchFence.ts";

const recordsDir = NodePath.join(import.meta.dirname, "testdata", "records");
const goldenDigest = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const goldenAccount = "scratch";
// Between the stale golden's expiry (11:00) and the closed golden's (13:00).
const noon = Date.parse("2026-12-10T12:00:00Z");

const golden = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.readFileString(NodePath.join(recordsDir, name));
  });

const fenceDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launch-fence-" });
  const dir = NodePath.join(root, "fence");
  yield* fs.makeDirectory(dir);
  return { root, dir, file: NodePath.join(dir, `${goldenAccount}.json`) };
});

const fenceAt = (dir: string, enforced = false) => make({ dir, account: goldenAccount, enforced });

const withFence = (dir: string) => Layer.effect(LaunchFence, fenceAt(dir));

it.layer(NodeServices.layer)("LaunchFence", (it) => {
  it.effect("reads the open golden as an empty file that means no record", () =>
    Effect.gen(function* () {
      assert.equal(yield* golden("open.txt"), "");
      const { dir } = yield* fenceDir;
      assert.isNull(yield* (yield* fenceAt(dir)).read);
    }),
  );

  it.effect("reads a missing directory as open", () =>
    Effect.gen(function* () {
      const { root } = yield* fenceDir;
      const fence = yield* fenceAt(NodePath.join(root, "never-created"));
      assert.isNull(yield* fence.read);
    }),
  );

  it.effect("reads the closed golden as closed with the record and without the digest", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, file } = yield* fenceDir;
      yield* fs.writeFileString(file, yield* golden("closed.json"));
      yield* TestClock.setTime(noon);
      const hold = yield* (yield* fenceAt(dir)).read;
      assert.equal(hold?.state, "closed");
      assert.equal(hold?.record?.id, "f-1234abcd");
      assert.equal(hold?.record?.account, goldenAccount);
      assert.equal(hold?.record?.expires_at, "2026-12-10T13:00:00Z");
      assert.equal(hold?.record?.renewed_at, "2026-12-10T11:00:00Z");
      assert.notProperty(hold?.record ?? {}, "token_sha256");
      assert.notInclude(JSON.stringify(hold), goldenDigest);
    }),
  );

  it.effect("reads the stale golden as stale", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, file } = yield* fenceDir;
      yield* fs.writeFileString(file, yield* golden("stale.json"));
      yield* TestClock.setTime(noon);
      const hold = yield* (yield* fenceAt(dir)).read;
      assert.equal(hold?.state, "stale");
      assert.equal(hold?.record?.id, "f-abcd1234");
      assert.notInclude(JSON.stringify(hold), goldenDigest);
    }),
  );

  it.effect.each([
    "unreadable-badjson.json",
    "unreadable-wrong-account.json",
    "unreadable-future-version.json",
  ])("reads %s as unreadable", (name) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, file } = yield* fenceDir;
      yield* fs.writeFileString(file, yield* golden(name));
      yield* TestClock.setTime(noon);
      const hold = yield* (yield* fenceAt(dir)).read;
      assert.equal(hold?.state, "unreadable");
      assert.isString(hold?.reason);
      assert.isAbove(hold?.reason?.length ?? 0, 0);
      assert.isUndefined(hold?.record);
      assert.notInclude(JSON.stringify(hold), goldenDigest);
    }),
  );

  it.effect("flips from closed to stale exactly at expires_at", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, file } = yield* fenceDir;
      yield* fs.writeFileString(file, yield* golden("closed.json"));
      const fence = yield* fenceAt(dir);
      const expiresAt = Date.parse("2026-12-10T13:00:00Z");
      yield* TestClock.setTime(expiresAt - 1);
      assert.equal((yield* fence.read)?.state, "closed");
      yield* TestClock.setTime(expiresAt);
      assert.equal((yield* fence.read)?.state, "stale");
      yield* TestClock.setTime(expiresAt + 1);
      assert.equal((yield* fence.read)?.state, "stale");
    }),
  );

  it.effect("sees a release and a new close between two reads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, file } = yield* fenceDir;
      yield* TestClock.setTime(noon);
      const fence = yield* fenceAt(dir);
      assert.isNull(yield* fence.read);
      yield* fs.writeFileString(file, yield* golden("closed.json"));
      assert.equal((yield* fence.read)?.state, "closed");
      yield* fs.remove(file);
      assert.isNull(yield* fence.read);
      yield* fs.writeFileString(file, yield* golden("closed.json"));
      assert.equal((yield* fence.read)?.state, "closed");
    }),
  );

  it.effect("reads an empty or blank file as unreadable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, file } = yield* fenceDir;
      const fence = yield* fenceAt(dir);
      yield* fs.writeFileString(file, "");
      assert.equal((yield* fence.read)?.state, "unreadable");
      yield* fs.writeFileString(file, "  \n");
      assert.equal((yield* fence.read)?.state, "unreadable");
    }),
  );

  it.effect("reads every malformed record as unreadable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, file } = yield* fenceDir;
      yield* TestClock.setTime(noon);
      const fence = yield* fenceAt(dir);
      const closed = JSON.parse(yield* golden("closed.json")) as Record<string, unknown>;
      const variants: ReadonlyArray<readonly [string, unknown]> = [
        ["missing expires_at", { ...closed, expires_at: undefined }],
        ["unparsable expires_at", { ...closed, expires_at: "tomorrow" }],
        ["impossible expires_at", { ...closed, expires_at: "2026-02-30T00:00:00Z" }],
        ["missing closed_at", { ...closed, closed_at: undefined }],
        ["unparsable renewed_at", { ...closed, renewed_at: "soon" }],
        ["missing digest", { ...closed, token_sha256: undefined }],
        ["version 0", { ...closed, v: 0 }],
        ["version 2", { ...closed, v: 2 }],
        ["version as text", { ...closed, v: "1" }],
        ["no account", { ...closed, account: undefined }],
        ["a JSON array", []],
        ["a JSON string", "closed"],
        ["JSON null", null],
      ];
      for (const [name, value] of variants) {
        yield* fs.writeFileString(file, JSON.stringify(value));
        const hold = yield* fence.read;
        assert.equal(hold?.state, "unreadable", name);
      }
    }),
  );

  it.effect("ignores keys it does not know", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, file } = yield* fenceDir;
      yield* TestClock.setTime(noon);
      const closed = JSON.parse(yield* golden("closed.json")) as Record<string, unknown>;
      yield* fs.writeFileString(file, JSON.stringify({ ...closed, from_the_future: [1, 2] }));
      assert.equal((yield* (yield* fenceAt(dir)).read)?.state, "closed");
    }),
  );

  it.effect("reads a directory standing where the record belongs as unreadable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, file } = yield* fenceDir;
      yield* fs.makeDirectory(file);
      assert.equal((yield* (yield* fenceAt(dir)).read)?.state, "unreadable");
    }),
  );

  it.effect("reads a file standing where the directory belongs as unreadable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root } = yield* fenceDir;
      const notADirectory = NodePath.join(root, "plain-file");
      yield* fs.writeFileString(notADirectory, "x");
      assert.equal((yield* (yield* fenceAt(notADirectory)).read)?.state, "unreadable");
    }),
  );

  it.effect("reads a permission error as unreadable, not open", () =>
    Effect.gen(function* () {
      const { dir } = yield* fenceDir;
      const real = yield* FileSystem.FileSystem;
      const denied = {
        ...real,
        readFileString: (path: string) =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "readFileString",
              pathOrDescriptor: path,
              description: "denied",
            }),
          ),
      } satisfies FileSystem.FileSystem;
      const fence = yield* fenceAt(dir).pipe(Effect.provideService(FileSystem.FileSystem, denied));
      assert.equal((yield* fence.read)?.state, "unreadable");
    }),
  );

  it.effect.each(["../outside", "a/b", "a\\b", "..", "x..y", ""])(
    "reads the account %j as unreadable without joining it into a path",
    (account) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { root, dir } = yield* fenceDir;
        yield* TestClock.setTime(noon);
        const closed = JSON.parse(yield* golden("closed.json")) as Record<string, unknown>;
        yield* fs.writeFileString(
          NodePath.join(root, "outside.json"),
          JSON.stringify({ ...closed, account }),
        );
        const hold = yield* (yield* make({ dir, account, enforced: false })).read;
        assert.equal(hold?.state, "unreadable");
        assert.isUndefined(hold?.record);
      }),
  );

  it.effect("passes enforced through", () =>
    Effect.gen(function* () {
      const { dir } = yield* fenceDir;
      assert.isTrue((yield* fenceAt(dir, true)).enforced);
      assert.isFalse((yield* fenceAt(dir, false)).enforced);
    }),
  );

  const writeAndProvide = (name: string | null) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, file } = yield* fenceDir;
      yield* TestClock.setTime(noon);
      if (name !== null) yield* fs.writeFileString(file, yield* golden(name));
      return dir;
    });

  const states = [
    { name: null, state: "open" },
    { name: "closed.json", state: "closed" },
    { name: "stale.json", state: "stale" },
    { name: "unreadable-badjson.json", state: "unreadable" },
    { name: "unreadable-wrong-account.json", state: "unreadable" },
    { name: "unreadable-future-version.json", state: "unreadable" },
  ] as const;

  it.effect.each(states)(
    "authorizes an update only on a closed fence ($state: $name)",
    ({ name, state }) =>
      Effect.gen(function* () {
        const dir = yield* writeAndProvide(name);
        const outcome = yield* requireValidClosedFence.pipe(
          Effect.provide(withFence(dir)),
          Effect.result,
        );
        if (state === "closed") {
          assert.equal(outcome._tag, "Success");
          assert.equal(outcome._tag === "Success" ? outcome.success.state : null, "closed");
          return;
        }
        assert.equal(outcome._tag, "Failure");
        const error = outcome._tag === "Failure" ? outcome.failure : null;
        assert.equal(error?._tag, "LaunchFenceUpdateNotAuthorizedError");
        assert.equal(error?.cause, state);
        assert.include(error?.message, "Take or renew the fence");
        assert.notInclude(error?.message, goldenDigest);
        assert.notInclude(JSON.stringify(error?.hold ?? null), goldenDigest);
      }),
  );

  it.effect.each(states)(
    "refuses a launch unless the fence is open ($state: $name)",
    ({ name, state }) =>
      Effect.gen(function* () {
        const dir = yield* writeAndProvide(name);
        const outcome = yield* refuseLaunch.pipe(Effect.provide(withFence(dir)), Effect.result);
        if (state === "open") {
          assert.equal(outcome._tag, "Success");
          return;
        }
        assert.equal(outcome._tag, "Failure");
        const error = outcome._tag === "Failure" ? outcome.failure : null;
        assert.equal(error?._tag, "LaunchFenceHeldError");
        assert.equal(error?.hold.state, state);
        assert.include(error?.message, "paused for an update");
        assert.notInclude(error?.message, goldenDigest);
        assert.notInclude(JSON.stringify(error?.hold ?? null), goldenDigest);
      }),
  );

  it.effect(
    "stops authorizing an update once the clock passes expiry, while launches stay refused",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { dir, file } = yield* fenceDir;
        yield* TestClock.setTime(noon);
        yield* fs.writeFileString(file, yield* golden("closed.json"));
        const provided = withFence(dir);
        const before = yield* requireValidClosedFence.pipe(Effect.provide(provided), Effect.result);
        assert.equal(before._tag, "Success");
        yield* TestClock.setTime(Date.parse("2026-12-10T13:00:00Z"));
        const after = yield* requireValidClosedFence.pipe(Effect.provide(provided), Effect.flip);
        assert.equal(after.cause, "stale");
        const launch = yield* refuseLaunch.pipe(Effect.provide(provided), Effect.flip);
        assert.equal(launch.hold.state, "stale");
      }),
  );

  it.effect("defaults to not enforced and an open fence when nothing provides it", () =>
    Effect.gen(function* () {
      const fence = yield* LaunchFence;
      assert.isFalse(fence.enforced);
      assert.isNull(yield* fence.read);
      yield* refuseLaunch;
      const refused = yield* requireValidClosedFence.pipe(Effect.flip);
      assert.equal(refused.cause, "open");
    }),
  );

  it.effect("updateAuthorization succeeds only for closed", () =>
    Effect.sync(() => {
      assert.isNull(updateAuthorization({ state: "closed" }));
      assert.equal(updateAuthorization(null)?.cause, "open");
      const stale = { state: "stale" } as const;
      assert.equal(updateAuthorization(stale)?.cause, "stale");
      assert.deepStrictEqual(updateAuthorization(stale)?.hold, stale);
      const unreadable = { state: "unreadable", reason: "the file is empty" } as const;
      assert.equal(updateAuthorization(unreadable)?.cause, "unreadable");
      assert.deepStrictEqual(updateAuthorization(unreadable)?.hold, unreadable);
    }),
  );

  const locate = (env: NodeJS.ProcessEnv, ...[uid = 1234]: [uid?: number | null]) =>
    resolveLocation.pipe(
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(HostProcess.UserId, uid ?? undefined),
    );

  it.effect("uses DP_FENCE_DIR and DP_FENCE_ACCOUNT when set", () =>
    Effect.gen(function* () {
      const location = yield* locate({
        DP_FENCE_DIR: "/srv/fence",
        DP_FENCE_ACCOUNT: "ops",
        XDG_STATE_HOME: "/ignored",
        HOME: "/ignored",
      });
      assert.deepStrictEqual(location, { dir: "/srv/fence", account: "ops", enforced: false });
    }),
  );

  it.effect("falls back to XDG_STATE_HOME, then HOME, and to the uid account", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* locate({ XDG_STATE_HOME: "/xdg", HOME: "/home/me" }), {
        dir: "/xdg/dp/fence",
        account: "uid-1234",
        enforced: false,
      });
      assert.deepStrictEqual(yield* locate({ HOME: "/home/me" }, 0), {
        dir: "/home/me/.local/state/dp/fence",
        account: "uid-0",
        enforced: false,
      });
    }),
  );

  it.effect("treats empty variables as unset", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* locate({
          DP_FENCE_DIR: "",
          DP_FENCE_ACCOUNT: "",
          XDG_STATE_HOME: "",
          HOME: "/home/me",
        }),
        { dir: "/home/me/.local/state/dp/fence", account: "uid-1234", enforced: false },
      );
    }),
  );

  it.effect("keeps a user id of 0 in the account and names an unknown one", () =>
    Effect.gen(function* () {
      assert.equal((yield* locate({ HOME: "/h" }, 0)).account, "uid-0");
      assert.equal((yield* locate({ HOME: "/h" }, null)).account, "uid-unknown");
    }),
  );

  it.effect("reads T3CODE_LAUNCH_FENCE_ENFORCE as a boolean that defaults to false", () =>
    Effect.gen(function* () {
      assert.isFalse((yield* locate({ HOME: "/h" })).enforced);
      assert.isTrue((yield* locate({ HOME: "/h", T3CODE_LAUNCH_FENCE_ENFORCE: "true" })).enforced);
      assert.isFalse(
        (yield* locate({ HOME: "/h", T3CODE_LAUNCH_FENCE_ENFORCE: "false" })).enforced,
      );
    }),
  );

  it.effect("enforces the fence and warns when the enforce setting is malformed", () =>
    Effect.gen(function* () {
      const warnings: unknown[] = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(message);
      });
      const location = yield* locate({ HOME: "/h", T3CODE_LAUNCH_FENCE_ENFORCE: "sometimes" }).pipe(
        Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      );
      assert.isTrue(location.enforced);
      assert.lengthOf(warnings, 1);
      assert.include(JSON.stringify(warnings[0]), "T3CODE_LAUNCH_FENCE_ENFORCE");
    }),
  );

  it.effect("provides the fence from the environment through the layer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, file } = yield* fenceDir;
      yield* TestClock.setTime(noon);
      yield* fs.writeFileString(file, yield* golden("closed.json"));
      const fence = yield* Effect.service(LaunchFence).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.Environment, {
          DP_FENCE_DIR: dir,
          DP_FENCE_ACCOUNT: goldenAccount,
          T3CODE_LAUNCH_FENCE_ENFORCE: "true",
        }),
      );
      assert.isTrue(fence.enforced);
      assert.equal((yield* fence.read)?.state, "closed");
      yield* fs.remove(file);
      assert.isNull(yield* fence.read);
    }),
  );
});
