import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";

const decodeReport = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.Literal("SUCCESS"),
      num_turns: Schema.Literal(0),
      response: Schema.String,
    }),
  ),
);

const quotaKinds = {
  "Weekly Limit Remaining": { kind: "weekly", duration: 7 * 24 * 60, label: "Weekly" },
  "Five Hour Limit Remaining": { kind: "session", duration: 5 * 60, label: "5-hour" },
} as const;

export function parseAntigravityCliQuota(stdout: string): readonly ServerProviderUsageWindow[] {
  const report = decodeReport(stdout);
  if (Option.isNone(report)) return [];
  const windows = new Map<string, ServerProviderUsageWindow>();
  for (const line of report.value.response.split(/\r?\n/u)) {
    const [group, type, percentage, reset, ...extra] = line
      .split("\t")
      .map((value) => value.trim());
    if (
      !group ||
      !type ||
      !percentage ||
      extra.length > 0 ||
      !/^[\p{L}\p{N}][\p{L}\p{N} &()/_+.-]{0,79}$/u.test(group) ||
      !/^\d{1,3}(?:\.\d+)?%$/u.test(percentage)
    )
      continue;
    if (type !== "Weekly Limit Remaining" && type !== "Five Hour Limit Remaining") continue;
    const meter = quotaKinds[type];
    const remaining = Number(percentage.slice(0, -1));
    if (remaining > 100) continue;
    const id = `${group.toLowerCase()}:${meter.kind}`;
    // The CLI uses the Unix epoch when no reset time is known.
    const resetsAt = reset
      ? DateTime.make(reset).pipe(
          Option.filter((time) => DateTime.toEpochMillis(time) > 0),
          Option.map(DateTime.formatIso),
          Option.getOrUndefined,
        )
      : undefined;
    windows.set(id, {
      id,
      kind: meter.kind,
      label: `${group} · ${meter.label}`,
      usedPercent: 100 - remaining,
      windowDurationMins: meter.duration,
      ...(resetsAt === undefined ? {} : { resetsAt }),
    });
  }
  return [...windows.values()];
}

const MINIMUM_QUOTA_VERSION = "1.1.11";

export const readAntigravityCliQuota = Effect.fn("UsageLimitSources.readAntigravityCliQuota")(
  function* () {
    const env = yield* HostProcess.Environment;
    const executable = yield* resolveCommandPath("agy", { env });
    if (executable === null)
      return { error: "Antigravity CLI (agy) was not found on this environment's PATH." };
    const files = yield* FileSystem.FileSystem;
    const cwd = yield* files.makeTempDirectoryScoped({ prefix: "t3-antigravity-quota-" });
    const run = (args: readonly string[], maxStdoutBytes: number) =>
      spawnAndCollect(
        executable,
        ChildProcess.make(executable, args, {
          cwd,
          env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "true", MISE_OFFLINE: "1" },
          extendEnv: false,
          stdin: "ignore",
          shell: false,
        }),
        { maxStdoutBytes },
      );
    const version = yield* run(["--version"], 4 * 1024).pipe(
      Effect.timeout("5 seconds"),
      Effect.option,
    );
    const installedVersion = Option.isSome(version) ? version.value.stdout.trim() : "";
    if (
      Option.isNone(version) ||
      version.value.code !== 0 ||
      !/^v?\d+\.\d+\.\d+(?:\+[\w.-]+)?$/u.test(installedVersion) ||
      compareSemverVersions(installedVersion, MINIMUM_QUOTA_VERSION) < 0
    ) {
      return {
        error: `Cannot verify read-only quota support. Upgrade Antigravity CLI to ${MINIMUM_QUOTA_VERSION} or later.`,
      };
    }
    const result = yield* run(
      ["-p", "/usage", "--output-format", "json", "--print-timeout", "15s"],
      64 * 1024,
    );
    const windows = result.code === 0 ? parseAntigravityCliQuota(result.stdout) : [];
    return windows.length === 0
      ? {
          error:
            "Antigravity CLI did not report model quotas. Check that agy is up to date and signed in on this environment.",
        }
      : { windows };
  },
  Effect.scoped,
  Effect.timeout("25 seconds"),
  Effect.orElseSucceed(() => ({ error: "Could not read Antigravity CLI quotas." })),
);
