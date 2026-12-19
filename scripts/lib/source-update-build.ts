import { SOURCE_UPDATE_CONFIG_FILE, SourceUpdateConfigJson } from "@t3tools/shared/sourceUpdate";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

/** Names the source-update.json a build should carry; relative to the repo root. */
export const SOURCE_UPDATE_CONFIG_ENV = "T3CODE_DESKTOP_SOURCE_UPDATE_CONFIG";

export const SOURCE_UPDATE_EXTRA_RESOURCES = [
  {
    from: `apps/desktop/prod-resources/${SOURCE_UPDATE_CONFIG_FILE}`,
    to: SOURCE_UPDATE_CONFIG_FILE,
  },
  { from: "apps/desktop/prod-resources/app-update.yml", to: "app-update.yml" },
] as const;

// The desktop takes an app-update.yml as the sign that updates are configured. A source build
// has no feed, so this one only carries that sign; electron-updater never reads it.
const SOURCE_UPDATE_APP_UPDATE_YML = [
  "# Written by scripts/lib/source-update-build.ts. This build updates by rebuilding from its",
  `# checkout, as ${SOURCE_UPDATE_CONFIG_FILE} beside this file describes.`,
  "provider: generic",
  `url: ${SOURCE_UPDATE_CONFIG_FILE}`,
  "",
].join("\n");

export class SourceUpdateConfigError extends Schema.TaggedError<SourceUpdateConfigError>()(
  "SourceUpdateConfigError",
  {
    configPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not read the source update configuration at ${this.configPath}.`;
  }
}

const decodeConfig = Schema.decodeUnknownEffect(SourceUpdateConfigJson);
const encodeConfig = Schema.encodeEffect(SourceUpdateConfigJson);

/**
 * Stages the source update configuration when `T3CODE_DESKTOP_SOURCE_UPDATE_CONFIG` names one.
 * Relative paths in the file resolve against the file's own directory. Returns whether it did.
 */
export const stageSourceUpdateResources = Effect.fn("stageSourceUpdateResources")(
  function* (input: { readonly repoRoot: string; readonly stageProdResourcesDir: string }) {
    const configured = yield* Config.String(SOURCE_UPDATE_CONFIG_ENV).pipe(Config.option);
    if (Option.isNone(configured) || configured.value.trim().length === 0) return false;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const configPath = path.resolve(input.repoRoot, configured.value.trim());
    const config = yield* fs.readFileString(configPath).pipe(
      Effect.flatMap(decodeConfig),
      Effect.mapError((cause) => new SourceUpdateConfigError({ configPath, cause })),
    );
    const configDir = path.dirname(configPath);
    const resolved = {
      ...config,
      checkout: path.resolve(configDir, config.checkout),
      outputDir: path.resolve(configDir, config.outputDir),
    };
    const text = yield* encodeConfig(resolved).pipe(
      Effect.mapError((cause) => new SourceUpdateConfigError({ configPath, cause })),
    );
    yield* fs.writeFileString(
      path.join(input.stageProdResourcesDir, SOURCE_UPDATE_CONFIG_FILE),
      `${text}\n`,
    );
    yield* fs.writeFileString(
      path.join(input.stageProdResourcesDir, "app-update.yml"),
      SOURCE_UPDATE_APP_UPDATE_YML,
    );
    yield* Effect.log(`[desktop-artifact] Source updates follow ${resolved.checkout}`);
    return true;
  },
);
