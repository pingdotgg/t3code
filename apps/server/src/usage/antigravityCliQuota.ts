import { UsageLimitSourceId, type UsageLimitSourceSnapshot } from "@t3tools/contracts";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AntigravityInstallation from "../provider/AntigravityInstallation.ts";

const QuotaReport = Schema.Struct({
  status: Schema.Literal("SUCCESS"),
  num_turns: Schema.Literal(0),
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          buckets: Schema.Array(
            Schema.Struct({
              id: Schema.String,
              name: Schema.String,
              disabled: Schema.optional(Schema.Boolean),
              remaining_fraction: Schema.optional(Schema.Finite),
              reset_time: Schema.optional(Schema.String),
            }),
          ),
        }),
      ),
    }),
  }),
});

const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(QuotaReport));

export function parseAntigravityCliQuota(output: string, checkedAt: string) {
  const report = decodeReport(output);
  if (report._tag === "None") return undefined;
  const quotaAccounts = report.value.command.data.groups.flatMap((group) => {
    const label = group.name.trim();
    if (!label) return [];
    const windows = group.buckets.flatMap((bucket) => {
      const id = bucket.id.trim();
      const kind = id === "gemini-5h" ? "session" : id === "gemini-weekly" ? "weekly" : undefined;
      const label = bucket.name.trim();
      const remaining = bucket.remaining_fraction;
      if (
        kind === undefined ||
        !label ||
        bucket.disabled ||
        remaining === undefined ||
        remaining < 0 ||
        remaining > 1
      ) {
        return [];
      }
      const reset = Date.parse(bucket.reset_time ?? "");
      return [
        {
          id,
          kind,
          label: label.replace(/\s+Remaining$/i, ""),
          usedPercent: (1 - remaining) * 100,
          // The CLI uses the Unix epoch when Google reports no reset date.
          ...(reset > 0 ? { resetsAt: new Date(reset).toISOString() } : {}),
        } as const,
      ];
    });
    windows.sort((a, b) => Number(a.kind === "weekly") - Number(b.kind === "weekly"));
    return windows.length > 0 ? [{ id: label, label, windows }] : [];
  });
  return quotaAccounts.length > 0
    ? ({
        id: UsageLimitSourceId.make("antigravity-cli"),
        kind: "antigravityCli",
        label: "Antigravity CLI",
        checkedAt,
        accounts: [],
        quotaAccounts,
      } satisfies UsageLimitSourceSnapshot)
    : undefined;
}

export class AntigravityCliQuota extends Context.Reference<
  Effect.Effect<UsageLimitSourceSnapshot | undefined>
>("t3/usage/AntigravityCliQuota", { defaultValue: () => Effect.succeed(undefined) }) {}

export const layer = Layer.effect(
  AntigravityCliQuota,
  Effect.gen(function* () {
    const installation = yield* AntigravityInstallation.AntigravityInstallation;
    const files = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return Effect.gen(function* () {
      const executable = yield* installation.acquire();
      const cwd = yield* files.makeTempDirectoryScoped({ prefix: "t3-agy-quota-" });
      const command = (args: ReadonlyArray<string>) =>
        ChildProcess.make(executable.executablePath, args, {
          cwd,
          extendEnv: true,
          env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true", TMPDIR: cwd, TEMP: cwd, TMP: cwd },
          stdin: "ignore",
          forceKillAfter: "1 second",
        });
      const version = executable.version ?? (yield* spawner.string(command(["--version"]))).trim();
      if (!/^\d+\.\d+\.\d+/.test(version) || compareSemverVersions(version, "1.5.18") < 0) {
        return undefined;
      }
      const output = yield* spawner.string(
        command(["--print", "/usage", "--output-format", "json", "--print-timeout", "8s"]),
      );
      return parseAntigravityCliQuota(output, DateTime.formatIso(yield* DateTime.now));
    }).pipe(
      Effect.scoped,
      Effect.timeout("15 seconds"),
      Effect.orElseSucceed(() => undefined),
    );
  }),
);
