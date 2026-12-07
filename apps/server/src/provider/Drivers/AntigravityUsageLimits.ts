// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFSP from "node:fs/promises";

import type {
  AntigravityAuthMethod,
  ProviderInstanceId,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AntigravityInstallation from "../AntigravityInstallation.ts";

const USAGE_PROBE_TIMEOUT_MS = 20_000;
const MAX_USAGE_STDOUT_BYTES = 256 * 1024;

class AntigravityUsageProbeError extends Schema.TaggedError<AntigravityUsageProbeError>()(
  "AntigravityUsageProbeError",
  { cause: Schema.Defect() },
) {}

const REMOVED_ENV_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
]);

interface RawUsageBucket {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly window?: unknown;
  readonly remaining_fraction?: unknown;
  readonly reset_time?: unknown;
}

interface RawUsageGroup {
  readonly name?: unknown;
  readonly buckets?: unknown;
}

function normalizeWindowId(rawId: string): string {
  // Sort Gemini windows before third-party windows when windows are ordered by id.
  return rawId.startsWith("3p-") ? `third-party-${rawId.slice(3)}` : rawId;
}

function classifyWindow(rawWindow: string): {
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly windowDurationMins?: number;
  readonly shortWindow: string;
} {
  const normalized = rawWindow.trim().toLowerCase();
  if (normalized === "5h" || normalized === "5-hour" || normalized === "session") {
    return { kind: "session", windowDurationMins: 300, shortWindow: "5h" };
  }
  if (normalized === "weekly" || normalized === "7d" || normalized === "week") {
    return { kind: "weekly", windowDurationMins: 10_080, shortWindow: "weekly" };
  }
  if (normalized === "monthly" || normalized === "30d" || normalized === "month") {
    return { kind: "monthly", shortWindow: "monthly" };
  }
  return { kind: "other", shortWindow: rawWindow.trim() || "limit" };
}

function formatGroupPrefix(groupName: string): string {
  const trimmed = groupName.trim();
  if (/^gemini\b/i.test(trimmed)) return "Gemini";
  if (/claude/i.test(trimmed) && /gpt/i.test(trimmed)) return "Claude/GPT";
  return trimmed.replace(/\s+models?$/i, "") || "Antigravity";
}

function parseValidResetTime(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const ms = Date.parse(trimmed);
  // Antigravity emits 1970-01-01T00:00:00Z for unused 100% buckets.
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

export function parseAntigravityUsageLimitsOutput(
  stdout: string,
  input: {
    readonly checkedAt: string;
    readonly credentialFingerprint?: string;
  },
): ServerProviderUsageLimits | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const root = parsed as Record<string, unknown>;
  if (root["status"] !== "SUCCESS") return null;
  const command = root["command"];
  if (typeof command !== "object" || command === null) return null;
  const data = (command as Record<string, unknown>)["data"];
  if (typeof data !== "object" || data === null) return null;
  const groups = (data as Record<string, unknown>)["groups"];
  if (!Array.isArray(groups)) return null;

  const windows: ServerProviderUsageWindow[] = [];
  const seenIds = new Set<string>();
  for (const rawGroup of groups) {
    if (typeof rawGroup !== "object" || rawGroup === null) continue;
    const group = rawGroup as RawUsageGroup;
    const groupName = typeof group.name === "string" ? group.name : "";
    const groupPrefix = formatGroupPrefix(groupName);
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const rawBucket of buckets) {
      if (typeof rawBucket !== "object" || rawBucket === null) continue;
      const bucket = rawBucket as RawUsageBucket;
      if (
        typeof bucket.remaining_fraction !== "number" ||
        !Number.isFinite(bucket.remaining_fraction)
      ) {
        continue;
      }
      const rawId = typeof bucket.id === "string" ? bucket.id.trim() : "";
      const rawWindow = typeof bucket.window === "string" ? bucket.window : "";
      const { kind, windowDurationMins, shortWindow } = classifyWindow(rawWindow);
      const id = normalizeWindowId(rawId || `${groupPrefix.toLowerCase()}-${shortWindow}`);
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const remaining = Math.max(0, Math.min(1, bucket.remaining_fraction));
      const usedPercent = clampPercent(Math.round((1 - remaining) * 1000) / 10);
      const resetsAt = parseValidResetTime(bucket.reset_time);
      windows.push({
        id,
        kind,
        label: `${groupPrefix} ${shortWindow}`,
        usedPercent,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
      });
    }
  }

  if (windows.length === 0) return null;
  return {
    ...makeUsageLimits({ checkedAt: input.checkedAt, windows }),
    ...(input.credentialFingerprint !== undefined
      ? { credentialFingerprint: input.credentialFingerprint }
      : {}),
  };
}

function buildUsageProbeEnv(input: {
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly tmpHome: string;
  readonly profileDirectory: string;
  readonly platform: NodeJS.Platform;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(input.baseEnv)) {
    if (!REMOVED_ENV_KEYS.has(key.toUpperCase())) env[key] = value;
  }
  return {
    ...env,
    HOME: input.tmpHome,
    ...(input.platform === "win32" ? { USERPROFILE: input.tmpHome } : {}),
    GEMINI_HOME: input.profileDirectory,
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    SSH_CONNECTION: input.baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
  };
}

export const probeAntigravityUsageLimits = Effect.fn("probeAntigravityUsageLimits")(
  function* (input: {
    readonly instanceId: ProviderInstanceId;
    readonly authMethod: AntigravityAuthMethod;
    readonly profileDirectory: string;
    readonly binaryPath: string;
    readonly baseEnv: NodeJS.ProcessEnv;
    readonly platform: NodeJS.Platform;
  }): Effect.fn.Return<
    ServerProviderUsageLimits | undefined,
    never,
    | AntigravityInstallation.AntigravityInstallation
    | ChildProcessSpawner.ChildProcessSpawner
    | FileSystem.FileSystem
    | Path.Path
  > {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (input.authMethod !== "oauth-personal") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }

    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const acpDirectory = path.join(input.profileDirectory, "antigravity-acp");
    const tokenPath = path.join(acpDirectory, "antigravity-oauth-token");
    const hasToken = yield* fileSystem.exists(tokenPath).pipe(Effect.orElseSucceed(() => false));
    if (!hasToken) {
      return undefined;
    }

    const installation = yield* AntigravityInstallation.AntigravityInstallation;
    const executable = yield* installation
      .resolve(input.binaryPath, input.baseEnv)
      .pipe(Effect.option);
    if (Option.isNone(executable)) {
      return undefined;
    }

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const runProbe = Effect.scoped(
      Effect.gen(function* () {
        const tmpHome = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-usage-",
        });
        const geminiDir = path.join(tmpHome, ".gemini");
        yield* fileSystem.makeDirectory(geminiDir, { recursive: true });
        const cliLink = path.join(geminiDir, "antigravity-cli");
        const linkType = input.platform === "win32" ? "junction" : "dir";
        yield* Effect.tryPromise({
          try: () => NodeFSP.symlink(acpDirectory, cliLink, linkType),
          catch: (cause) => new AntigravityUsageProbeError({ cause }),
        });

        const env = buildUsageProbeEnv({
          baseEnv: input.baseEnv,
          tmpHome,
          profileDirectory: input.profileDirectory,
          platform: input.platform,
        });

        const child = yield* spawner.spawn(
          ChildProcess.make(executable.value.executablePath, ["usage", "--json"], {
            cwd: tmpHome,
            env,
            extendEnv: false,
            shell: false,
          }),
        );
        yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkScoped);
        const stdout = yield* collectUint8StreamText({
          stream: child.stdout,
          maxBytes: MAX_USAGE_STDOUT_BYTES,
        });
        const exitCode = yield* child.exitCode;
        if (Number(exitCode) !== 0) {
          return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
        }
        const parsed = parseAntigravityUsageLimitsOutput(stdout.text, {
          checkedAt,
          credentialFingerprint: `instance:${input.instanceId}`,
        });
        return parsed ?? makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
      }),
    );

    const result = yield* runProbe.pipe(
      Effect.timeoutOption(USAGE_PROBE_TIMEOUT_MS),
      Effect.orElseSucceed(() =>
        Option.some(makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" })),
      ),
    );
    return Option.isSome(result)
      ? result.value
      : makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
  },
);
