import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeSettings, ThreadId } from "@t3tools/contracts";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { CLAUDE_BYOK_ENVIRONMENT_OVERRIDES } from "../../../provider/Drivers/ClaudeHome.ts";
import { discoverClaudeSkills } from "../../../provider/Drivers/ClaudeSkills.ts";
import type {
  ClaudeAgentSdkQueryOpenInput,
  ClaudeAgentSdkQueryRunnerError,
  ClaudeAgentSdkQuerySession,
} from "../ClaudeAdapterSupport.ts";

const encodeSettingsJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** Opens a Claude BYOK query with a private settings file so credentials stay out of argv. */
export function openClaudeByokQuery(input: {
  readonly request: ClaudeAgentSdkQueryOpenInput;
  readonly openQuery: (
    request: ClaudeAgentSdkQueryOpenInput,
  ) => Effect.Effect<ClaudeAgentSdkQuerySession, ClaudeAgentSdkQueryRunnerError>;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly onSettingsError: (cause: unknown) => ClaudeAgentSdkQueryRunnerError;
}): Effect.Effect<ClaudeAgentSdkQuerySession, ClaudeAgentSdkQueryRunnerError> {
  if (!input.request.byok) return input.openQuery(input.request);
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const closeSettings = Scope.close(scope, Exit.void);
      const { options } = input.request;
      const settings = typeof options.settings === "object" ? options.settings : {};
      const openWithSettings = Effect.gen(function* () {
        const directory = yield* input.fileSystem.makeTempDirectoryScoped({
          prefix: "t3code-claude-byok-",
        });
        const settingsPath = input.path.join(directory, "settings.json");
        // Claude's user settings can override the subprocess environment.
        yield* input.fileSystem.writeFileString(
          settingsPath,
          encodeSettingsJson({
            ...settings,
            apiKeyHelper: "",
            env: {
              ...settings.env,
              ...CLAUDE_BYOK_ENVIRONMENT_OVERRIDES,
              ANTHROPIC_BASE_URL: options.env?.ANTHROPIC_BASE_URL ?? "",
              ANTHROPIC_API_KEY: options.env?.ANTHROPIC_API_KEY ?? "",
              ANTHROPIC_AUTH_TOKEN: options.env?.ANTHROPIC_AUTH_TOKEN ?? "",
              ANTHROPIC_CUSTOM_HEADERS: options.env?.ANTHROPIC_CUSTOM_HEADERS ?? "",
              CLAUDE_CONFIG_DIR: options.env?.CLAUDE_CONFIG_DIR ?? "",
            },
          }),
          { flag: "wx", mode: 0o600 },
        );
        return settingsPath;
      }).pipe(
        Scope.provide(scope),
        Effect.mapError(input.onSettingsError),
        Effect.flatMap((settingsPath) =>
          input.openQuery({
            ...input.request,
            options: { ...options, settings: settingsPath },
          }),
        ),
      );
      const session = yield* restore(openWithSettings).pipe(Effect.onError(() => closeSettings));
      return {
        ...session,
        messages: session.messages.pipe(Stream.ensuring(closeSettings)),
        close: session.close.pipe(Effect.ensuring(closeSettings)),
      };
    }),
  );
}

/** Strips conflicting Anthropic/BYOK keys and pins the selected BYOK model across Claude tiers. */
export function buildClaudeByokQuerySettings(input: {
  readonly baseSettings: ClaudeSdkSettings | string | undefined;
  readonly apiModelId: string;
  readonly nativeEnv: Readonly<Record<string, string>> | undefined;
}): ClaudeSdkSettings {
  const baseObject = typeof input.baseSettings === "object" ? input.baseSettings : {};
  return {
    ...baseObject,
    env: {
      ...Object.fromEntries(
        Object.entries(baseObject.env ?? {}).filter(
          ([name]) =>
            !name.startsWith("ANTHROPIC_") &&
            !Object.hasOwn(CLAUDE_BYOK_ENVIRONMENT_OVERRIDES, name) &&
            name !== "CLAUDE_CONFIG_DIR",
        ),
      ),
      ANTHROPIC_MODEL: input.apiModelId,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: input.apiModelId,
      ANTHROPIC_DEFAULT_SONNET_MODEL: input.apiModelId,
      ANTHROPIC_DEFAULT_OPUS_MODEL: input.apiModelId,
      CLAUDE_CODE_SUBAGENT_MODEL: input.apiModelId,
      ...input.nativeEnv,
    },
  } as ClaudeSdkSettings;
}

export const readClaudeUserInvocableSkills = Effect.fnUntraced(function* (input: {
  readonly threadId: ThreadId;
  readonly cwd: string | null;
  readonly settings: ClaudeSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly mcpSessions: McpProviderSessions.McpProviderSessions["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const disabled = new Set((yield* input.mcpSessions.read(input.threadId))?.tools?.disabledSkills);
  return yield* discoverClaudeSkills(
    input.settings,
    input.cwd ?? undefined,
    input.environment,
  ).pipe(
    Effect.map(
      (skills) =>
        new Map(
          skills
            .filter(
              (skill) =>
                skill.enabled && skill.userInvocable !== false && !disabled.has(skill.name),
            )
            .map((skill) => [skill.name, skill]),
        ),
    ),
    Effect.provideService(FileSystem.FileSystem, input.fileSystem),
    Effect.provideService(Path.Path, input.path),
  );
});
