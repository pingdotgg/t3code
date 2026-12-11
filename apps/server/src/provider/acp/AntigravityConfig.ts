import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts/orchestrationV2";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/capabilities";
import type { AcpSessionModeState } from "@t3tools/provider-acp/server/sessionConfig";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  type AntigravitySkillsProbeError,
  readAntigravityPlugins,
} from "../Drivers/AntigravitySkills.ts";

export function parseAntigravityVersion(version: string | null | undefined) {
  const match = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? "");
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareAntigravityVersions(
  left: ReadonlyArray<number>,
  right: ReadonlyArray<number>,
) {
  for (let index = 0; index < 3; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

// `agy acp` 1.5.1 offers every model to every ACP client; older runtimes allowlist editors.
export const OPEN_MODEL_ACCESS_RELEASE = [1, 5, 1] as const;

/** Whether a runtime that reported its version serves T3 Code, not only allowlisted editors. */
export const antigravityServesT3Code = (version: string) => {
  const parsed = parseAntigravityVersion(version);
  return parsed === undefined || compareAntigravityVersions(parsed, OPEN_MODEL_ACCESS_RELEASE) >= 0;
};

export function antigravitySessionMode(
  modeId: string,
  modeState: AcpSessionModeState | undefined,
): string {
  if (modeId === "auto") {
    return modeState?.availableModes.some((mode) => mode.id === "auto") === true
      ? "auto"
      : "default";
  }
  return modeId === "yolo" || modeId === "auto_edit" ? "default" : modeId;
}

export function antigravityModelOptions(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
) {
  const model = configOptions.find((option) => option.id === "model");
  if (model?.type !== "select") return [];
  return model.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options));
}

/** Runtime 1.4 reports thinking as its own option; 1.3 encoded it in the model ID. */
export function antigravityThinkingConfig(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
) {
  const option = configOptions?.find((candidate) => candidate.category === "thought_level");
  return option?.type === "select" ? option : undefined;
}

/**
 * The listed model a runtime 1.3 ID belongs to: 1.4 lists `gemini-3.8-flash` where 1.3 listed
 * `gemini-3.8-flash-high`. The agent still accepts a saved old ID, so pass it through; the
 * current model may have no thinking option.
 */
export function legacyAntigravityFamily(listed: ReadonlyArray<string>, model: string) {
  return listed
    .filter((family) => model.startsWith(`${family}-`))
    .toSorted((left, right) => right.length - left.length)[0];
}

export const AntigravityProviderCapabilities = {
  ...AcpProviderCapabilities,
  sessions: {
    ...AcpProviderCapabilities.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
  },
  tools: {
    ...AcpProviderCapabilities.tools,
    supportsMcpTools: true,
    supportsBackgroundWait: true,
  },
  subagents: {
    ...AcpProviderCapabilities.subagents,
    supportsSubagents: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

const Configuration = Schema.Record(Schema.String, Schema.Unknown);
const decodeConfiguration = Schema.decodeEffect(Schema.fromJsonString(Configuration));
const decodeConfigurationObject = Schema.decodeUnknownEffect(Configuration);

/** Whether `hooks.json` and `mcp_config.json` in `directory` configure nothing agy would run. */
const isConfigurationDirectoryClean = Effect.fn("AntigravityTextGeneration.isDirectoryClean")(
  function* (directory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const name of ["hooks.json", "mcp_config.json"]) {
      const configurationPath = path.join(directory, name);
      const info = yield* fs
        .stat(configurationPath)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
      if (info === undefined) {
        continue;
      }
      if (info.type !== "File" || info.size > 64_000n) {
        return false;
      }
      // CLI 1.5.8 writes a 0-byte mcp_config.json before any server exists.
      const empty = yield* fs.readFileString(configurationPath).pipe(
        Effect.flatMap((text) =>
          text.trim().length === 0
            ? Effect.succeed(true)
            : decodeConfiguration(text).pipe(
                Effect.flatMap((configuration) =>
                  decodeConfigurationObject(
                    // agy reads only `mcpServers`. Keys beside `hooks` still count as hook groups.
                    name === "mcp_config.json" || Object.keys(configuration).length === 1
                      ? (configuration[name === "hooks.json" ? "hooks" : "mcpServers"] ??
                          configuration)
                      : configuration,
                  ),
                ),
                Effect.map((configuration) => Object.keys(configuration).length === 0),
              ),
        ),
        Effect.orElseSucceed(() => false),
      );
      if (!empty) return false;
    }
    return true;
  },
);

export const isProfileClean = Effect.fn("AntigravityTextGeneration.isProfileClean")(function* (
  profileDirectory: string,
  readPlugins: Effect.Effect<
    ReadonlyArray<{ readonly directory: string }>,
    AntigravitySkillsProbeError,
    FileSystem.FileSystem | Path.Path
  >,
) {
  const path = yield* Path.Path;
  if (!(yield* isConfigurationDirectoryClean(path.join(profileDirectory, "config")))) {
    return false;
  }
  const plugins = yield* readPlugins.pipe(Effect.orElseSucceed(() => undefined));
  if (plugins === undefined) return false;
  for (const plugin of plugins) {
    // agy reads plugin MCP servers only from these files at the plugin root.
    if (!(yield* isConfigurationDirectoryClean(plugin.directory))) return false;
  }
  return true;
});

/** Global and plugin hooks and MCP servers can run before a helper can deny a tool request. */
export const isAntigravityTextGenerationAvailable = (input: {
  readonly profileDirectory: string;
  readonly userHome: string;
}) => isProfileClean(input.profileDirectory, readAntigravityPlugins(input));

/** Length-delimited fields only; varints and fixed values are skipped. */
export function protoFields(bytes: Uint8Array): ReadonlyArray<readonly [number, Uint8Array]> {
  const fields: Array<readonly [number, Uint8Array]> = [];
  let offset = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined) throw new Error("Truncated varint");
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("Overlong varint");
  };
  while (offset < bytes.length) {
    const key = varint();
    const wire = key % 8;
    const field = Math.floor(key / 8);
    if (wire === 0) varint();
    else if (wire === 1) offset += 8;
    else if (wire === 5) offset += 4;
    else if (wire === 2) {
      const length = varint();
      if (offset + length > bytes.length) throw new Error("Truncated field");
      fields.push([field, bytes.subarray(offset, offset + length)]);
      offset += length;
    } else throw new Error("Unsupported wire type");
  }
  if (offset > bytes.length) throw new Error("Truncated field");
  return fields;
}

// `agy` 1.5.30 expands a leading `~` in the user's skills.json; older runtimes keep it relative.
const SKILLS_CONFIG_HOME_RELEASE = [1, 5, 30] as const;

/** False for an unknown version, so an unverified runtime keeps the older resolution. */
export const antigravityExpandsSkillsConfigHome = (version: string | null | undefined) => {
  const parsed = parseAntigravityVersion(version);
  return (
    parsed !== undefined && compareAntigravityVersions(parsed, SKILLS_CONFIG_HOME_RELEASE) >= 0
  );
};
