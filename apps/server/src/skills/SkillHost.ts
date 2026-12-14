import {
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  SkillManagerError,
  type SkillTarget,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { codexConnectionMode } from "@t3tools/shared/codexByok";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import { antigravityUserSkillDirectories } from "../provider/Drivers/AntigravitySkills.ts";

export class SkillHost extends Context.Service<
  SkillHost,
  {
    readonly targets: Effect.Effect<ReadonlyArray<SkillTarget>, SkillManagerError>;
    readonly discovered: Effect.Effect<
      ReadonlyArray<{ readonly name: string; readonly path: string; readonly provider: string }>
    >;
    readonly busy: Effect.Effect<boolean, SkillManagerError>;
    readonly refresh: (targets: ReadonlyArray<SkillTarget>) => Effect.Effect<void>;
  }
>()("t3/skills/SkillHost") {}

const decodeHome = Schema.decodeUnknownEffect(
  Schema.Struct({ homePath: Schema.optionalKey(Schema.String) }),
);
const isSkillManagerError = Schema.is(SkillManagerError);
const PROVIDER_TARGET_LABELS: ReadonlyMap<string, string> = new Map([
  ["codex", "Codex"],
  ["claudeAgent", "Claude Code"],
  ["cursor", "Cursor"],
  ["grok", "Grok"],
  ["opencode", "OpenCode"],
  ["antigravity", "Antigravity"],
]);
const providerTargetLabel = (driver: string, id: string): string =>
  PROVIDER_TARGET_LABELS.get(driver) ?? id;
const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const secrets = yield* SecretResolver.SecretResolver;
  // Optional: the registry is absent in unit tests and builds without provider hydration.
  const instanceRegistry = yield* Effect.serviceOption(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
  );
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const targets = Effect.gen(function* () {
    const current = yield* settings.getSettings;
    const result: SkillTarget[] = [];
    // Drivers declare where their instance reads skills; live instances are authoritative.
    const liveInstances = Option.match(instanceRegistry, {
      onNone: () => undefined,
      onSome: (registry) => registry.listInstances,
    });
    const resolvedLive = liveInstances === undefined ? [] : yield* liveInstances;
    const covered = new Set<string>();
    for (const instance of resolvedLive) {
      covered.add(instance.instanceId);
      if (!instance.enabled || instance.skillTarget === undefined) continue;
      result.push({
        id: instance.instanceId,
        label:
          instance.displayName || providerTargetLabel(instance.driverKind, instance.instanceId),
        directory: path.resolve(instance.skillTarget.directory),
        providerInstanceId: ProviderInstanceId.make(instance.instanceId),
      });
    }
    for (const [id, instance] of Object.entries(deriveProviderInstanceConfigMap(current))) {
      // Live instances already reported their target; only unresolved enabled ones fall back.
      if (covered.has(id) || !resolveProviderInstanceEnabled(instance)) continue;
      const config = yield* decodeHome(instance.config ?? {}).pipe(
        Effect.orElseSucceed(() => ({}) as { homePath?: string }),
      );
      const env = { ...environment };
      for (const entry of instance.environment ?? []) {
        if (
          entry.valueRedacted ||
          !["HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "GROK_HOME", "XDG_CONFIG_HOME"].includes(
            entry.name,
          )
        )
          continue;
        const value =
          typeof entry.value === "string" ? entry.value : (yield* secrets.read([entry.value]))[0];
        if (value === undefined)
          return yield* new SkillManagerError({ operation: "targets", reason: "authentication" });
        env[entry.name] = value;
      }
      const userHome = env.HOME || home;
      const configuredHome = config.homePath?.trim()
        ? expandHomePath(config.homePath, home)
        : undefined;
      let directory: string | undefined;
      switch (instance.driver) {
        case "codex":
          directory = path.join(
            codexConnectionMode(instance.config) === "byok"
              ? path.join(stateDir, "providers", "codex", id, "byok")
              : configuredHome || env.CODEX_HOME || path.join(userHome, ".codex"),
            "skills",
          );
          break;
        case "claudeAgent":
          directory = path.join(
            configuredHome || env.CLAUDE_CONFIG_DIR || path.join(userHome, ".claude"),
            "skills",
          );
          break;
        case "cursor":
          directory = path.join(userHome, ".cursor", "skills");
          break;
        case "grok":
          directory = path.join(env.GROK_HOME || path.join(userHome, ".grok"), "skills");
          break;
        case "opencode":
          directory = path.join(
            env.XDG_CONFIG_HOME || path.join(userHome, ".config"),
            "opencode",
            "skills",
          );
          break;
        case "antigravity":
          directory = antigravityUserSkillDirectories(path, path.join(userHome, ".gemini"))[0];
          break;
      }
      if (directory)
        result.push({
          id,
          label: instance.displayName || providerTargetLabel(instance.driver, id),
          directory: path.resolve(directory),
          providerInstanceId: ProviderInstanceId.make(id),
        });
    }
    result.push({
      id: "directory:shared",
      label: "Shared skills",
      directory: path.join(home, ".agents", "skills"),
    });
    if (yield* fs.exists(path.join(home, ".codebuddy")))
      result.push({
        id: "directory:codebuddy",
        label: "CodeBuddy",
        directory: path.join(home, ".codebuddy", "skills"),
      });
    return result;
  }).pipe(
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "targets", reason: "io", cause }),
    ),
  );
  const busy = sql<{
    count: number;
  }>`SELECT count(*) AS count FROM orchestration_v2_projection_runs WHERE status IN ('preparing', 'starting', 'running', 'waiting')`.pipe(
    Effect.map((rows) => (rows[0]?.count ?? 0) > 0),
    Effect.mapError((cause) => new SkillManagerError({ operation: "busy", reason: "io", cause })),
  );
  // Canonicalization runs inside SkillHost.refresh's tracing span.
  const canonicalDirectory = Effect.fnUntraced(function* (directory: string) {
    return yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => path.resolve(directory)));
  });
  const refresh = Effect.fn("SkillHost.refresh")(function* (bound: ReadonlyArray<SkillTarget>) {
    const sharedDirectory = yield* canonicalDirectory(path.join(home, ".agents", "skills"));
    const boundDirectories = new Set(
      yield* Effect.forEach(bound, (target) => canonicalDirectory(target.directory)),
    );
    if (
      bound.some((target) => target.id === "directory:shared") ||
      boundDirectories.has(sharedDirectory)
    ) {
      yield* providers.refresh();
      return;
    }
    const ids = new Set<ProviderInstanceId>(
      bound.flatMap((target) => (target.providerInstanceId ? [target.providerInstanceId] : [])),
    );
    if (boundDirectories.size > 0) {
      const currentTargets = yield* targets.pipe(Effect.orElseSucceed(() => []));
      for (const candidate of currentTargets) {
        if (!candidate.providerInstanceId) continue;
        const candidateDirectory = yield* canonicalDirectory(candidate.directory);
        if (boundDirectories.has(candidateDirectory)) {
          ids.add(candidate.providerInstanceId);
          continue;
        }
        // Antigravity reads both ~/.gemini/config/skills and ~/.gemini/antigravity-cli/skills.
        const geminiRoot = path.dirname(path.dirname(candidate.directory));
        const [configSkills, cliSkills] = antigravityUserSkillDirectories(path, geminiRoot);
        if (
          path.resolve(candidate.directory) === path.resolve(configSkills) &&
          boundDirectories.has(yield* canonicalDirectory(cliSkills))
        ) {
          ids.add(candidate.providerInstanceId);
        }
      }
    }
    yield* Effect.forEach([...ids], (id) => providers.refreshInstance(id), { discard: true });
  });
  const discovered = providers.getProviders.pipe(
    Effect.map((entries) =>
      entries.flatMap((entry) =>
        entry.skills.map((skill) => ({
          name: skill.name,
          path: skill.path,
          provider: entry.instanceId,
        })),
      ),
    ),
  );
  return SkillHost.of({ targets, busy, refresh, discovered });
});
export const layer = Layer.effect(SkillHost, make);
