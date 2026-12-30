import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts/orchestrationV2";
import type { AntigravityAuthMethod } from "@t3tools/contracts/settings";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/capabilities";
import type { AcpSessionModeState } from "@t3tools/provider-acp/server/sessionConfig";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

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

// 1.5.26 keeps each session's MCP headers apart, and 1.6.1 runs a resumed session's commands in its
// new directory.
const SHARED_PROCESS_RELEASE = [1, 6, 1] as const;
const SWITCHED_OFF = ["0", "false", "no", "off"];

/** Whether threads can share one `agy acp`. Windows has no shell shim for their variables. */
export const antigravitySharesProcess = (input: {
  readonly platform: NodeJS.Platform;
  readonly authMethod: AntigravityAuthMethod;
  readonly version: string | null;
  readonly environment: NodeJS.ProcessEnv;
  readonly mcpServers: ReadonlyArray<EffectAcpSchema.McpServer>;
}) => {
  const parsed = parseAntigravityVersion(input.version);
  const setting = input.environment.T3CODE_ANTIGRAVITY_SHARED_PROCESS?.trim().toLowerCase();
  return (
    !SWITCHED_OFF.includes(setting ?? "") &&
    input.platform !== "win32" &&
    // Its credentials once stopped working an hour after sign-in. Idle release hides that
    // in a process of one thread, but not in a shared one, and nobody has tried it there yet.
    input.authMethod !== "agent-platform" &&
    // agy runs a command server until its process ends, not until the session closes. T3 runs most
    // of them itself, behind a URL. Those that start with every session stay with agy.
    !input.mcpServers.some((server) => "command" in server) &&
    parsed !== undefined &&
    compareAntigravityVersions(parsed, SHARED_PROCESS_RELEASE) >= 0
  );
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

/** Global hooks and MCP servers can run before a helper can deny a tool request. */
export const isAntigravityTextGenerationAvailable = Effect.fn(
  "isAntigravityTextGenerationAvailable",
)(function* (profileDirectory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const name of ["hooks.json", "mcp_config.json"]) {
    const configurationPath = path.join(profileDirectory, "config", name);
    if (!(yield* fs.exists(configurationPath))) {
      continue;
    }
    const info = yield* fs.stat(configurationPath);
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
                  configuration[name === "hooks.json" ? "hooks" : "mcpServers"] ?? configuration,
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
});

/**
 * Return length-delimited fields and skip varints and fixed values. In partial mode, stop at
 * the first parse error and keep any available bytes of a truncated field.
 */
export function protoFields(
  bytes: Uint8Array,
  options?: { readonly partial?: boolean },
): ReadonlyArray<readonly [number, Uint8Array]> {
  const fields: Array<readonly [number, Uint8Array]> = [];
  try {
    readProtoFields(bytes, fields);
  } catch (error) {
    if (options?.partial !== true) throw error;
  }
  return fields;
}

function readProtoFields(bytes: Uint8Array, fields: Array<readonly [number, Uint8Array]>) {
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
      fields.push([field, bytes.subarray(offset, offset + length)]);
      if (offset + length > bytes.length) throw new Error("Truncated field");
      offset += length;
    } else throw new Error("Unsupported wire type");
  }
  if (offset > bytes.length) throw new Error("Truncated field");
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
