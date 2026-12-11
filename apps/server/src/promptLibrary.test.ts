import { ProjectId, type MessageClosing, type SavedPrompt } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "./config.ts";
import * as PromptLibrary from "./promptLibrary.ts";

const prompt = (id: string, scope: SavedPrompt["scope"]): SavedPrompt => ({
  id,
  name: `Prompt ${id}`,
  text: `Text ${id}`,
  scope,
});

const closing = (id: string, scope: MessageClosing["scope"]): MessageClosing => ({
  id,
  name: `Closing ${id}`,
  text: `Closing text ${id}`,
  scope,
  mode: "auto",
  enabled: true,
});

/** A profile's server: its own home, sharing `sharedStateDir` with the others. */
const openProfile = (baseDir: string, sharedStateDir: string) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig.pipe(
      Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
    );
    const context = yield* Layer.build(
      PromptLibrary.layer.pipe(
        Layer.provide(Layer.succeed(ServerConfig.ServerConfig, { ...config, sharedStateDir })),
      ),
    );
    return { config, library: Context.get(context, PromptLibrary.PromptLibraryService) };
  });

describe("prompt library", () => {
  it.effect("keeps profile items per profile and shares the rest across profiles", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-prompt-library-" });
      const sharedStateDir = path.join(root, "userdata");
      const work = yield* openProfile(root, sharedStateDir);
      const home = yield* openProfile(path.join(root, "profiles", "home"), sharedStateDir);
      const projectId = ProjectId.make("project-1");

      yield* work.library.update({ _tag: "upsertPrompt", prompt: prompt("own", "profile") });
      yield* work.library.update({ _tag: "upsertPrompt", prompt: prompt("everyone", "all") });
      yield* work.library.update({
        _tag: "upsertClosing",
        closing: closing("project", { kind: "project", projectId }),
      });
      yield* home.library.update({
        _tag: "upsertClosing",
        closing: closing("general", { kind: "general" }),
      });

      const homeView = yield* home.library.get;
      assert.deepEqual(
        homeView.prompts.map((item) => item.id),
        ["everyone"],
      );
      assert.deepEqual(
        homeView.closings.map((item) => item.id),
        ["general"],
      );
      const workView = yield* work.library.get;
      assert.deepEqual(
        workView.prompts.map((item) => item.id),
        ["own", "everyone"],
      );
      assert.deepEqual(
        workView.closings.map((item) => item.id),
        ["project", "general"],
      );

      // Moving a prompt to every profile takes it out of this profile's file, in one step.
      yield* work.library.update({ _tag: "upsertPrompt", prompt: prompt("own", "all") });
      assert.deepEqual(
        (yield* home.library.get).prompts.map((item) => item.id),
        ["everyone", "own"],
      );
      assert.deepEqual(
        (yield* work.library.get).prompts.map((item) => item.id),
        ["everyone", "own"],
      );

      yield* home.library.update({ _tag: "removePrompt", id: "everyone" });
      assert.deepEqual(
        (yield* work.library.get).prompts.map((item) => item.id),
        ["own"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses to overwrite a file it could not read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-prompt-library-" });
      const { config, library } = yield* openProfile(root, path.join(root, "userdata"));
      const profileFile = path.join(config.stateDir, "prompt-library.json");
      yield* fs.writeFileString(profileFile, "{ not json");

      assert.deepEqual((yield* library.get).prompts, []);
      const refused = yield* library
        .update({ _tag: "upsertPrompt", prompt: prompt("own", "profile") })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "PromptLibraryError");
      assert.equal(yield* fs.readFileString(profileFile), "{ not json");

      // The other file still saves.
      yield* library.update({ _tag: "upsertPrompt", prompt: prompt("everyone", "all") });
      assert.deepEqual(
        (yield* library.get).prompts.map((item) => item.id),
        ["everyone"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
