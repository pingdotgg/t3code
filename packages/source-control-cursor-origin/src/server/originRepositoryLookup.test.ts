import { assert, describe, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { userFacingSourceControlDetail } from "@t3tools/source-control-core/server/SourceControlProvider";

import * as OriginCli from "./OriginCli.ts";
import * as OriginSourceControlProvider from "./OriginSourceControlProvider.ts";

type HostService = SourceControlHost.SourceControlHost["Service"];

const unusedService = <T extends object>(name: string): T =>
  new Proxy({} as T, {
    get: (_, property) => () => Effect.die(`unexpected ${name}.${String(property)} call`),
  });

const makeProvider = (api: OriginCli.OriginCli["Service"]["api"]) =>
  OriginSourceControlProvider.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeFileSystem.layer,
        Layer.succeed(SourceControlHost.SourceControlHost, {
          settings: unusedService<HostService["settings"]>("host.settings"),
          process: unusedService<HostService["process"]>("host.process"),
          git: unusedService<HostService["git"]>("host.git"),
        }),
        Layer.mock(OriginCli.OriginCli)({ api }),
      ),
    ),
  );

describe("OriginSourceControlProvider.getRepositoryCloneUrls", () => {
  it.effect("normalizes owner/name and Cursor Origin URLs before querying the API", () =>
    Effect.gen(function* () {
      const requestedPaths: Array<string> = [];
      const provider = yield* makeProvider((input, schema) => {
        requestedPaths.push(input.path);
        return Schema.decodeEffect(schema)({ name: "mic-mute-tray" }).pipe(Effect.orDie);
      });

      const validInputs = [
        "bedair81/mic-mute-tray",
        "  bedair81/mic-mute-tray.git  ",
        "https://origin.cursor.com/bedair81/mic-mute-tray.git",
        "https://origin.cursor.com/bedair81/mic-mute-tray/",
        "git@origin.cursor.com:bedair81/mic-mute-tray.git",
        "ssh://git@origin.cursor.com/bedair81/mic-mute-tray.git",
        "https://cursor.com/codebase/bedair81/mic-mute-tray",
        "https://www.cursor.com/codebase/bedair81/mic-mute-tray/",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/tree/main",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/blob/main/README.md",
      ];

      for (const repository of validInputs) {
        const result = yield* provider.getRepositoryCloneUrls({ cwd: "/repo", repository });
        assert.deepStrictEqual(
          result,
          {
            nameWithOwner: "bedair81/mic-mute-tray",
            url: "https://origin.cursor.com/bedair81/mic-mute-tray.git",
            sshUrl: "https://origin.cursor.com/bedair81/mic-mute-tray.git",
          },
          repository,
        );
      }

      assert.deepStrictEqual(
        requestedPaths,
        validInputs.map(() => "/v1/origin/repos/bedair81/mic-mute-tray"),
      );
    }),
  );
});

describe("OriginSourceControlProvider.createRepository", () => {
  it.effect("attaches userFacingDetail when public visibility is requested", () =>
    Effect.gen(function* () {
      const provider = yield* makeProvider(() => Effect.die("unexpected api call"));
      const error = yield* Effect.flip(
        provider.createRepository({ cwd: "/repo", repository: "acme/notes", visibility: "public" }),
      );
      assert.strictEqual(
        userFacingSourceControlDetail(error.cause),
        "Cursor Origin repositories are private. Choose private visibility.",
      );
    }),
  );

  it.effect("attaches userFacingDetail when the repository name is invalid", () =>
    Effect.gen(function* () {
      const provider = yield* makeProvider(() => Effect.die("unexpected api call"));
      const error = yield* Effect.flip(
        provider.createRepository({
          cwd: "/repo",
          repository: "acme/too/many",
          visibility: "private",
        }),
      );
      assert.strictEqual(
        userFacingSourceControlDetail(error.cause),
        "Specify an Origin repository as owner/name or name.",
      );
    }),
  );

  it.effect("attaches userFacingDetail when making the new repository private fails", () =>
    Effect.gen(function* () {
      const provider = yield* makeProvider((input, schema) =>
        input.method === "POST"
          ? Schema.decodeEffect(schema)({ name: "notes" }).pipe(Effect.orDie)
          : Effect.fail(
              new OriginCli.OriginCliError({
                operation: "createRepository",
                cwd: input.cwd,
                reason: "failed",
                detail: "upstream patch failed",
              }),
            ),
      );
      const fiber = yield* Effect.forkChild(
        Effect.flip(
          provider.createRepository({
            cwd: "/repo",
            repository: "acme/notes",
            visibility: "private",
          }),
        ),
      );
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("1 second");
      const error = yield* Fiber.join(fiber);
      assert.strictEqual(
        userFacingSourceControlDetail(error.cause),
        "Created acme/notes, but could not make it private, so your Cursor team can still see it. Set it to private on cursor.com.",
      );
    }),
  );

  it.effect("sanitizes the repository name in the privacy warning userFacingDetail", () =>
    Effect.gen(function* () {
      const provider = yield* makeProvider((input, schema) =>
        input.method === "POST"
          ? Schema.decodeEffect(schema)({ name: "notes" }).pipe(Effect.orDie)
          : Effect.fail(
              new OriginCli.OriginCliError({
                operation: "createRepository",
                cwd: input.cwd,
                reason: "rate-limited",
                detail: "rate limited",
              }),
            ),
      );
      const error = yield* Effect.flip(
        provider.createRepository({
          cwd: "/repo",
          repository: "acme/notes\nsecret",
          visibility: "private",
        }),
      );
      assert.strictEqual(
        userFacingSourceControlDetail(error.cause),
        "Created acme/notes secret, but could not make it private, so your Cursor team can still see it. Set it to private on cursor.com.",
      );
    }),
  );
});
