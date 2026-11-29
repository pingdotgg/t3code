import * as NodeServices from "@effect/platform-node/NodeServices";
import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import { ClaudeSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { readClaudeLaunchArgSettings } from "./ClaudeLaunchSettings.ts";

const decodeSettings = Schema.decodeSync(ClaudeSettings);
const inlineSettings = (settings: Record<string, unknown>) =>
  JSON.stringify(JSON.stringify(settings));

it.layer(NodeServices.layer)("ClaudeLaunchSettings", (it) => {
  it.effect("merges repeated settings in order and rereads relative files in each thread cwd", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const overrides = {
        forceLoginMethod: "claudeai",
        apiKeyHelper: "",
        env: { ANTHROPIC_AUTH_TOKEN: "", CLAUDE_SECURESTORAGE_CONFIG_DIR: "/account" },
      } satisfies ClaudeSdkSettings;
      const settings = decodeSettings({
        // A flag-shaped append prompt is a value, not another settings source.
        launchArgs: `--append-system-prompt --settings --settings profile.json --settings=${inlineSettings(overrides)}`,
      });
      for (const name of ["first", "second"]) {
        const cwd = path.join(root, name);
        yield* fileSystem.makeDirectory(cwd);
        const profile = path.join(cwd, "profile.json");
        yield* fileSystem.writeFileString(
          profile,
          JSON.stringify({
            apiKeyHelper: "project-key-helper",
            env: { KEEP: name, ANTHROPIC_AUTH_TOKEN: "project-token" },
            permissions: { deny: ["Read(secret)"] },
          }),
        );
        assert.deepEqual(yield* readClaudeLaunchArgSettings({ settings, cwd, fileSystem, path }), {
          ...overrides,
          env: { KEEP: name, ...overrides.env },
          permissions: { deny: ["Read(secret)"] },
        });
        yield* fileSystem.writeFileString(profile, JSON.stringify({ env: { KEEP: "edited" } }));
        assert.deepEqual(yield* readClaudeLaunchArgSettings({ settings, cwd, fileSystem, path }), {
          ...overrides,
          env: { KEEP: "edited", ...overrides.env },
        });
      }
    }),
  );

  it.effect(
    "lets machine probes skip a missing relative file and keep later account overrides",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fileSystem.makeTempDirectoryScoped();
        const overrides = {
          forceLoginMethod: "claudeai",
          env: { ANTHROPIC_API_KEY: "" },
        } satisfies ClaudeSdkSettings;
        const settings = decodeSettings({
          launchArgs: `--settings per-project.json --settings ${inlineSettings(overrides)}`,
        });
        assert.deepEqual(
          yield* readClaudeLaunchArgSettings({
            settings,
            cwd,
            fileSystem,
            path,
            skipMissingRelativeFiles: true,
          }),
          overrides,
        );
        const error = yield* readClaudeLaunchArgSettings({ settings, cwd, fileSystem, path }).pipe(
          Effect.flip,
        );
        assert.equal(error.path, path.join(cwd, "per-project.json"));
      }),
  );

  it.effect(
    "keeps absolute missing files, malformed JSON, and permission failures visible to probes",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fileSystem.makeTempDirectoryScoped();
        yield* fileSystem.writeFileString(path.join(cwd, "invalid.json"), "{not json}");
        const blocked = path.join(cwd, "blocked.json");
        const permissionError = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "readFileString",
          pathOrDescriptor: blocked,
        });
        const guarded: FileSystem.FileSystem = {
          ...fileSystem,
          readFileString: (file, ...options) =>
            file === blocked
              ? Effect.fail(permissionError)
              : fileSystem.readFileString(file, ...options),
        };
        for (const value of [
          JSON.stringify(path.join(cwd, "missing.json")),
          "invalid.json",
          "blocked.json",
          "'{not json}'",
        ]) {
          const error = yield* readClaudeLaunchArgSettings({
            settings: decodeSettings({ launchArgs: `--settings ${value}` }),
            cwd,
            fileSystem: guarded,
            path,
            skipMissingRelativeFiles: true,
          }).pipe(Effect.flip);
          assert.equal(error._tag, "ClaudeSettingsLaunchArgError");
        }
      }),
  );
});
