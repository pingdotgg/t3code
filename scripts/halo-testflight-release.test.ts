import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { type HaloBuild } from "./halo-testflight-asc.ts";
import { readHaloUploadId } from "./halo-testflight.ts";

import {
  commitPodLock,
  decodeHaloReleaseState,
  deliverHaloRelease,
  findComparison,
  generateHaloTestNotes,
  nextHaloBuildNumber,
  type HaloReleaseState,
} from "./halo-testflight-release.ts";

const candidate = {
  version: "3.0.0",
  buildNumber: "6",
  source: "a".repeat(40),
  previousBuild: null,
  notes: "Open a thread and verify live progress.",
  progress: { _tag: "archived" as const, archiveHash: "signed-archive" },
};

const build = {
  id: "processed-build",
  uploadId: "transport-upload",
  version: "3.0.0",
  build: "6",
  processingState: "VALID",
  audience: "INTERNAL_ONLY",
  uploadedDate: "2026-12-05T00:00:00Z",
  distributed: false,
};

const processing = {
  id: "transport-upload",
  version: "3.0.0",
  build: "6",
  state: "PROCESSING",
};

const finished = {
  notesId: "english",
  groupId: "group",
  groupName: "Halo Internal",
  internalBuildState: "IN_BETA_TESTING",
};

const failure = { _tag: "SimulatedReleaseFailure" } as const;

it("counts Apple uploads that have not appeared in the builds list", () => {
  assert.strictEqual(
    nextHaloBuildNumber(
      {
        builds: [build],
        uploads: [
          { ...processing, build: "8" },
          { ...processing, version: "3.0.1", build: "30" },
        ],
      },
      "3.0.0",
    ),
    "9",
  );
});

it.effect("resumes an unconfirmed upload without sending the archive again", () =>
  Effect.gen(function* () {
    let local: HaloReleaseState = candidate;
    let uploads = 0;
    let visible = false;
    const operations = {
      releases: () =>
        Effect.sync(() => ({
          builds: visible ? [build] : [],
          uploads: visible ? [processing] : [],
        })),
      uploadEvidence: Effect.sync(() => (visible ? processing.id : undefined)),
      save: (state: typeof local) =>
        Effect.sync(() => {
          local = state;
        }),
      upload: () =>
        Effect.sync(() => {
          uploads += 1;
        }).pipe(Effect.andThen(Effect.fail(failure))),
      finish: () => Effect.succeed(finished),
      wait: Effect.void,
      attemptLimit: 1,
    };
    const first = yield* Effect.result(deliverHaloRelease(candidate, operations));
    assert.strictEqual(first._tag, "Failure");
    assert.strictEqual(local.progress._tag, "uploading");
    assert.strictEqual(uploads, 1);

    visible = true;
    const restored = yield* deliverHaloRelease(local, operations);
    assert.deepStrictEqual(restored.state.progress, {
      _tag: "available",
      archiveHash: "signed-archive",
      uploadId: processing.id,
      buildId: build.id,
    });
    assert.strictEqual(uploads, 1);
  }),
);

it.effect(
  "records the exact Apple build before publishing notes and resumes on a notes failure",
  () =>
    Effect.gen(function* () {
      let local: HaloReleaseState = candidate;
      let uploadCount = 0;
      let notesAttempts = 0;
      const operations = {
        releases: () =>
          Effect.sync(() => ({
            builds: uploadCount === 1 ? [build] : [],
            uploads: uploadCount === 1 ? [processing] : [],
          })),
        uploadEvidence: Effect.sync(() => (uploadCount === 1 ? processing.id : undefined)),
        save: (state: typeof local) =>
          Effect.sync(() => {
            local = state;
          }),
        upload: () =>
          Effect.sync(() => {
            uploadCount += 1;
          }),
        finish: (apple: HaloBuild, notes: string) =>
          Effect.gen(function* () {
            assert.strictEqual(
              local.progress._tag === "buildIdentified" ? local.progress.buildId : undefined,
              apple.id,
            );
            assert.strictEqual(notes, candidate.notes);
            notesAttempts++;
            if (notesAttempts === 1) return yield* Effect.fail(failure);
            return finished;
          }),
        wait: Effect.void,
        attemptLimit: 1,
      };

      const first = yield* Effect.result(deliverHaloRelease(candidate, operations));
      assert.strictEqual(first._tag, "Failure");
      assert.strictEqual(
        local.progress._tag === "buildIdentified" ? local.progress.buildId : undefined,
        build.id,
      );
      const restored = yield* deliverHaloRelease(local, operations);
      assert.strictEqual(restored.result.notesId, finished.notesId);
      assert.strictEqual(uploadCount, 1);
      assert.strictEqual(notesAttempts, 2);
    }),
);

it.effect("blocks a locally reserved build that Apple already has", () =>
  Effect.gen(function* () {
    let uploaded = false;
    const result = yield* Effect.result(
      deliverHaloRelease(candidate, {
        releases: () => Effect.succeed({ builds: [], uploads: [processing] }),
        save: () => Effect.void,
        uploadEvidence: Effect.undefined,
        upload: () =>
          Effect.sync(() => {
            uploaded = true;
          }),
        finish: () => Effect.succeed(finished),
        wait: Effect.void,
        attemptLimit: 1,
      }),
    );
    assert.strictEqual(result._tag, "Failure");
    assert.isFalse(uploaded);
  }),
);

it.effect("does not publish notes after a competing upload takes the reserved number", () =>
  Effect.gen(function* () {
    let competing = false;
    let published = false;
    const result = yield* Effect.result(
      deliverHaloRelease(candidate, {
        releases: () =>
          Effect.sync(() => ({
            builds: competing ? [build] : [],
            uploads: competing ? [processing] : [],
          })),
        save: () => Effect.void,
        uploadEvidence: Effect.undefined,
        upload: () =>
          Effect.sync(() => {
            competing = true;
          }).pipe(Effect.andThen(Effect.fail(failure))),
        finish: () =>
          Effect.sync(() => {
            published = true;
            return finished;
          }),
        wait: Effect.void,
        attemptLimit: 1,
      }),
    );
    assert.strictEqual(result._tag, "Failure");
    assert.isFalse(published);
  }),
);

it("generates notes for the changed mobile surfaces", () => {
  const notes = generateHaloTestNotes([
    "apps/mobile/push/watcher.mjs",
    "apps/mobile/src/features/threads/ThreadFeed.tsx",
    "apps/mobile/src/features/usage/UsageScreen.test.tsx",
    "scripts/halo-testflight.ts",
  ]);
  assert.include(notes, "Tap its alert");
  assert.include(notes, "Expand an activity group");
  assert.notInclude(notes, "Open Usage");
  assert.notInclude(notes, "Home Screen");
  assert.isUndefined(generateHaloTestNotes(undefined));
  assert.isUndefined(
    generateHaloTestNotes(["apps/mobile/src/features/threads/ThreadDetailScreen.tsx"]),
  );
});

it.layer(NodeServices.layer)("Xcode delivery evidence", (it) => {
  it.effect("recovers the ID Xcode received and ignores unrelated IDs from response URLs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const bundle = path.join(root, "Halo archive.xcdistributionlogs");
      const log = path.join(root, "upload.log");
      const deliveryLog = path.join(bundle, "ContentDelivery.log");
      const id = "12345678-abcd-1234-abcd-1234567890ab";
      const other = "12345678-abcd-1234-abcd-1234567890ac";
      yield* fs.makeDirectory(bundle);
      yield* fs.writeFileString(log, `2026-12-05 Created bundle at path "${bundle}".\n`);
      yield* fs.writeFileString(
        deliveryLog,
        `self: https://api.appstoreconnect.apple.com/v1/buildUploads/${other}\nReceived buildUploads ID: ${id}\n`,
      );
      assert.strictEqual(yield* readHaloUploadId(log), id);
      yield* fs.writeFileString(
        deliveryLog,
        `Received buildUploads ID: ${id}\nReceived buildUploads ID: ${other}\n`,
      );
      assert.isUndefined(yield* readHaloUploadId(log));
    }),
  );
});

it.effect("migrates legacy reserved, archived, uploading, identified, and completed states", () =>
  Effect.gen(function* () {
    const common = {
      version: "3.0.0",
      buildNumber: "9100",
      source: "a".repeat(40),
      previousBuild: null,
    };
    const cases = [
      [{ ...common, uploadStarted: false }, { _tag: "reserved" }],
      [
        { ...common, archiveHash: "hash", uploadStarted: false },
        { _tag: "archived", archiveHash: "hash" },
      ],
      [
        { ...common, notes: "notes", archiveHash: "hash", uploadStarted: true },
        { _tag: "uploading", archiveHash: "hash" },
      ],
      [
        { ...common, notes: "notes", archiveHash: "hash", uploadStarted: true, uploadId: "u" },
        { _tag: "uploadIdentified", archiveHash: "hash", uploadId: "u" },
      ],
      [
        {
          ...common,
          notes: "notes",
          archiveHash: "hash",
          uploadStarted: true,
          uploadId: "u",
          buildId: "b",
        },
        { _tag: "buildIdentified", archiveHash: "hash", uploadId: "u", buildId: "b" },
      ],
    ] as const;
    for (const [legacy, expected] of cases) {
      const result = yield* decodeHaloReleaseState(JSON.stringify(legacy));
      assert.deepStrictEqual(result.progress, expected);
    }
    const invalid = yield* Effect.result(
      decodeHaloReleaseState(
        JSON.stringify({
          ...common,
          archiveHash: "hash",
          uploadStarted: true,
          notes: "notes",
          buildId: "b",
        }),
      ),
    );
    assert.strictEqual(invalid._tag, "Failure");
    const malformedTagged = yield* Effect.result(
      decodeHaloReleaseState(
        JSON.stringify({ ...common, uploadStarted: false, progress: { _tag: "invalid" } }),
      ),
    );
    assert.strictEqual(malformedTagged._tag, "Failure");
  }),
);

it.effect("persists each delivery transition in order and never reuploads an available build", () =>
  Effect.gen(function* () {
    let local: HaloReleaseState = candidate;
    let uploadCount = 0;
    const transitions: string[] = [];
    const operations = {
      releases: () =>
        Effect.sync(() => ({
          builds: uploadCount ? [build] : [],
          uploads: uploadCount ? [processing] : [],
        })),
      uploadEvidence: Effect.sync(() => (uploadCount ? processing.id : undefined)),
      save: (state: HaloReleaseState) =>
        Effect.sync(() => {
          local = state;
          transitions.push(state.progress._tag);
        }),
      upload: () =>
        Effect.sync(() => {
          assert.strictEqual(local.progress._tag, "uploading");
          uploadCount++;
        }),
      finish: () => Effect.succeed(finished),
      wait: Effect.void,
      attemptLimit: 1,
    };
    const first = yield* deliverHaloRelease(candidate, operations);
    assert.deepStrictEqual(transitions, [
      "uploading",
      "uploadIdentified",
      "buildIdentified",
      "available",
    ]);
    const restored = yield* decodeHaloReleaseState(JSON.stringify(first.state));
    yield* deliverHaloRelease(restored, operations);
    assert.strictEqual(uploadCount, 1);
  }),
);

it.effect("fails immediately without polling when an upload fails with no upload ID", () =>
  Effect.gen(function* () {
    let waitCalls = 0;
    let releaseFetches = 0;
    const failed = yield* deliverHaloRelease(candidate, {
      releases: () =>
        Effect.sync(() => {
          releaseFetches += 1;
          return { builds: [], uploads: [] };
        }),
      save: () => Effect.void,
      uploadEvidence: Effect.undefined,
      upload: () => Effect.fail(failure),
      finish: () => Effect.succeed(finished),
      wait: Effect.sync(() => {
        waitCalls += 1;
      }),
      attemptLimit: 40,
    }).pipe(Effect.flip);
    assert.deepStrictEqual(failed, failure);
    assert.strictEqual(waitCalls, 0);
    assert.strictEqual(releaseFetches, 2);
  }),
);

it.effect("fails immediately without polling when resuming uploading state with no upload ID", () =>
  Effect.gen(function* () {
    let waitCalls = 0;
    let releaseFetches = 0;
    let uploads = 0;
    const uploading: HaloReleaseState = {
      ...candidate,
      progress: { _tag: "uploading", archiveHash: "signed-archive" },
    };
    const failed = yield* deliverHaloRelease(uploading, {
      releases: () =>
        Effect.sync(() => {
          releaseFetches += 1;
          return { builds: [], uploads: [] };
        }),
      save: () => Effect.void,
      uploadEvidence: Effect.undefined,
      upload: () =>
        Effect.sync(() => {
          uploads += 1;
        }),
      finish: () => Effect.succeed(finished),
      wait: Effect.sync(() => {
        waitCalls += 1;
      }),
      attemptLimit: 40,
    }).pipe(Effect.flip);
    assert.strictEqual(failed._tag, "HaloReleaseError");
    assert.include(failed.message, "buildUploads ID");
    assert.include(failed.message, "--retry-upload");
    assert.strictEqual(uploads, 0);
    assert.strictEqual(waitCalls, 0);
    assert.strictEqual(releaseFetches, 1);
  }),
);

it.layer(NodeServices.layer)("findComparison timestamp ordering", (it) => {
  it.effect("sorts RFC 3339 timestamps with different UTC offsets chronologically", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const earlierChronologically: HaloBuild = {
        ...build,
        id: "build-earlier",
        build: "5",
        distributed: true,
        // 17:30:00Z — lexically larger than 10:00:00-08:00, but chronologically earlier.
        uploadedDate: "2026-12-05T10:30:00-07:00",
      };
      const laterChronologically: HaloBuild = {
        ...build,
        id: "build-later",
        build: "6",
        distributed: true,
        // 18:00:00Z — chronologically newer than 10:30:00-07:00.
        uploadedDate: "2026-12-05T10:00:00-08:00",
      };
      const comparison = yield* findComparison(root, root, [
        earlierChronologically,
        laterChronologically,
      ]);
      assert.deepStrictEqual(comparison, {
        version: "3.0.0",
        buildNumber: "6",
        buildId: "build-later",
        source: null,
      });
    }),
  );
});

it.layer(NodeServices.layer)("pod lock adoption", (it) => {
  const setup = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const origin = path.join(root, "origin.git");
    const repo = path.join(root, "repo");
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const run = (cwd: string, ...args: string[]) =>
      spawner.string(ChildProcess.make("git", args, { cwd })).pipe(Effect.map((out) => out.trim()));
    yield* run(root, "init", "--quiet", "--bare", "--initial-branch=main", origin);
    yield* run(root, "init", "--quiet", "--initial-branch=main", repo);
    for (const [key, value] of [
      ["user.name", "Halo Test"],
      ["user.email", "halo-test@example.com"],
      ["core.hooksPath", "/dev/null"],
    ]) {
      yield* run(repo, "config", key!, value!);
    }
    const lockPath = path.join(repo, "apps", "mobile", "native", "ios", "Podfile.lock");
    yield* fs.makeDirectory(path.dirname(lockPath), { recursive: true });
    yield* fs.writeFileString(lockPath, "PODS:\n  - ClerkExpo (0.4.8)\n");
    yield* run(repo, "add", ".");
    yield* run(repo, "commit", "--quiet", "-m", "initial");
    yield* run(repo, "remote", "add", "origin", origin);
    yield* run(repo, "push", "--quiet", "origin", "main");
    return { fs, path, repo, origin, lockPath, run, source: yield* run(repo, "rev-parse", "HEAD") };
  });
  const lock = "PODS:\n  - ClerkExpo (1.0.0)\n";

  it.effect("commits the new lock on a clean main checkout and pushes it to origin", () =>
    Effect.gen(function* () {
      const { fs, repo, origin, lockPath, run, source } = yield* setup;
      const updated = yield* commitPodLock(repo, source, lock);
      assert.strictEqual(yield* fs.readFileString(lockPath), lock);
      assert.strictEqual(yield* run(repo, "rev-parse", "HEAD^"), source);
      assert.strictEqual(yield* run(origin, "rev-parse", "main"), updated);
      assert.strictEqual(yield* run(repo, "status", "--porcelain"), "");
    }),
  );

  it.effect("leaves a checkout that does not match origin untouched", () =>
    Effect.gen(function* () {
      const { fs, path, repo, origin, lockPath, run, source } = yield* setup;
      yield* fs.writeFileString(path.join(repo, "scratch.txt"), "local edit\n");
      const result = yield* Effect.flip(commitPodLock(repo, source, lock));
      assert.include(result.message, "clean main checkout");
      assert.strictEqual(yield* run(origin, "rev-parse", "main"), source);
      assert.notStrictEqual(yield* fs.readFileString(lockPath), lock);
    }),
  );
});
