import {
  LabServantError,
  LabServantGitOp,
  LabServantRefusal,
  LabServantRefusalReason,
  type LabServantActionResult,
  type LabServantEnvironment,
  type LabServantGitSummary,
  type LabServantHealthSummary,
  type LabServantJobDetail,
  type LabServantJobSummary,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import type { Tool } from "effect/ai";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "../../cli/config.ts";
import {
  jsonFlag,
  ThreadServerNotRunningError,
  ThreadServerUnreachableError,
  ThreadUsageError,
} from "../../cli/thread.ts";
import * as ServerConfig from "../../config.ts";
import { mcpToolSession, type McpToolSession } from "../../mcp/AcpMcpStdioBridge.ts";
import * as ExternalLauncher from "../../process/externalLauncher.ts";
import { readLiveServerRuntimeState } from "../../serverRuntimeState.ts";
import { canonicalEnvironmentName } from "../lib/names.ts";
import { LabServantOpenDestination, LabServantToolkit } from "../mcp/tools.ts";

/** A1: until a trusted approval path exists, the panel is the only way to discard data. */
const PANEL_GUIDANCE = "Run this from the LabServant panel in T3 Code.";
const DEFAULT_WAIT_SECONDS = 3_600;
const MAX_WAIT_SECONDS = 86_400;
/** Short `job_wait` calls, as `t3 thread` waits: no request is held open through a proxy or tunnel for long, and text mode prints new steps as they start. */
const WAIT_SLICE_SECONDS = 15;
const TEST_FILE = /^tests\/.+\.php$/;

// ── Errors ───────────────────────────────────────────────────────────────────

/** The server refused or failed a tool call; `reason` is set for a LabServant refusal. */
class LabServantCliError extends Schema.TaggedError<LabServantCliError>()("LabServantCliError", {
  detail: Schema.String,
  reason: Schema.optionalKey(Schema.String),
  environmentName: Schema.optionalKey(Schema.String),
  output: Schema.optionalKey(Schema.String),
  guidance: Schema.optionalKey(Schema.String),
}) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

/** The job ended in something other than success; its result is already printed. */
class LabServantJobNotDoneError extends Schema.TaggedError<LabServantJobNotDoneError>()(
  "LabServantJobNotDoneError",
  { jobId: Schema.String, status: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `Job ${this.jobId} ended ${this.status}.`;
  }
}

const isPrintedError = Schema.is(
  Schema.Union([
    LabServantCliError,
    ThreadServerNotRunningError,
    ThreadServerUnreachableError,
    ThreadUsageError,
  ]),
);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const printJson = (value: unknown) => Console.log(encodeJson(value));

/**
 * Prints expected failures as one line (or, with --json, one JSON object) on stderr,
 * so stdout stays the command's result.
 */
const report =
  (json: boolean) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapError((error) => {
        if (!isPrintedError(error)) return Effect.void;
        const fields =
          error._tag === "LabServantCliError"
            ? {
                error: error.detail,
                ...(error.reason === undefined ? {} : { reason: error.reason }),
                ...(error.environmentName === undefined
                  ? {}
                  : { environmentName: error.environmentName }),
                ...(error.guidance === undefined ? {} : { guidance: error.guidance }),
                ...(error.output === undefined ? {} : { output: error.output }),
              }
            : { error: error.message };
        return json
          ? Console.error(encodeJson(fields))
          : Console.error(
              [fields.error, "output" in fields ? fields.output : undefined, fields.guidance]
                .filter((line) => line !== undefined && line !== "")
                .join("\n"),
            );
      }),
    );

const guidanceFor = (refusal: LabServantRefusal) => {
  switch (refusal.reason) {
    case "approval-unavailable":
      return PANEL_GUIDANCE;
    case "confirm-mismatch":
      return refusal.environmentName === undefined
        ? undefined
        : `Pass --confirm ${refusal.environmentName}, or run this from the LabServant panel in T3 Code.`;
    default:
      return undefined;
  }
};

const fromLabServantError = (error: LabServantError) =>
  error._tag === "LabServantRefusal"
    ? new LabServantCliError({
        detail: error.message,
        reason: error.reason,
        ...(error.environmentName === undefined ? {} : { environmentName: error.environmentName }),
        ...(guidanceFor(error) === undefined ? {} : { guidance: guidanceFor(error)! }),
      })
    : new LabServantCliError({
        detail: error.message,
        ...(error.output === "" ? {} : { output: error.output }),
      });

const decodeFailureJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.toCodecJson(LabServantError)),
);
const REFUSAL_REASONS = LabServantRefusalReason.literals.map((reason) => ({
  reason,
  message: new LabServantRefusal({ reason }).message,
}));

/** A failed call's text: the encoded LabServant error, or just its message. */
const failureFromText = (text: string) =>
  Option.match(decodeFailureJson(text), {
    onSome: fromLabServantError,
    onNone: () => {
      const known = REFUSAL_REASONS.find(
        ({ message }) => text === message || text.endsWith(`: ${message}`),
      );
      if (known === undefined) {
        return new LabServantCliError({ detail: text || "The LabServant tool call failed." });
      }
      const environmentName = text === known.message ? undefined : text.split(": ")[0]!;
      return fromLabServantError(
        new LabServantRefusal({
          reason: known.reason,
          ...(environmentName === undefined ? {} : { environmentName }),
        }),
      );
    },
  });

// ── Tool calls ───────────────────────────────────────────────────────────────

type Tools = typeof LabServantToolkit.tools;
type ToolName = keyof Tools;

const ToolResult = Schema.Struct({
  isError: Schema.optional(Schema.Boolean),
  structuredContent: Schema.optional(Schema.Unknown),
  content: Schema.optional(
    Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) })),
  ),
});
const decodeToolResult = Schema.decodeUnknownEffect(ToolResult);
const decodeSuccess = Object.fromEntries(
  Object.entries(LabServantToolkit.tools).map(([name, tool]) => [
    name,
    // Every LabServant success schema is plain data with no decoding services.
    Schema.decodeUnknownEffect(Schema.toCodecJson(tool.successSchema as Schema.Codec<unknown>)),
  ]),
) as Record<ToolName, (input: unknown) => Effect.Effect<unknown, Schema.SchemaError>>;

const makeTools = (session: McpToolSession, origin: string) => ({
  call: Effect.fn("cli.labservant.callTool")(function* <K extends ToolName>(
    name: K,
    params: Tool.Parameters<Tools[K]>,
  ): Effect.fn.Return<Tool.Success<Tools[K]>, LabServantCliError | ThreadServerUnreachableError> {
    const unexpected = new LabServantCliError({
      detail: `The server sent an unexpected ${name} result. Update the t3 CLI to match the server.`,
    });
    const raw = yield* session.call(name, params).pipe(
      Effect.mapError((cause) =>
        cause.rpcError === undefined
          ? new ThreadServerUnreachableError({ origin, cause })
          : cause.rpcError.code === -32602 && cause.rpcError.message === `Tool '${name}' not found`
            ? new LabServantCliError({
                detail: `This T3 Code server has no LabServant ${name} tool. Update T3 Code, then retry.`,
              })
            : new LabServantCliError({
                detail: `The server refused the request: ${cause.rpcError.message.replaceAll(/\s*\n\s*/g, " ")}`,
              }),
      ),
    );
    const result = yield* decodeToolResult(raw).pipe(Effect.mapError(() => unexpected));
    if (result.isError === true) {
      return yield* failureFromText(
        result.content?.find((part) => part.text !== undefined)?.text ?? "",
      );
    }
    const decoded = yield* decodeSuccess[name](result.structuredContent).pipe(
      Effect.mapError(() => unexpected),
    );
    return decoded as Tool.Success<Tools[K]>;
  }),
});
type LabServantTools = ReturnType<typeof makeTools>;

/**
 * Signs in as a short-lived full-access MCP client of the running server, exactly as
 * `t3 thread` does, but against `/mcp/labservant`; the session is revoked on exit.
 */
const withLabServantTools = Effect.fn("cli.labservant.withTools")(function* <A, E, R>(
  flags: { readonly baseDir: Option.Option<string>; readonly json: boolean },
  run: (tools: LabServantTools) => Effect.Effect<A, E, R>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: flags.json });
  const minimumLogLevel = flags.json ? "Error" : config.logLevel;
  return yield* Effect.gen(function* () {
    const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
    if (Option.isNone(runtimeState)) {
      return yield* new ThreadServerNotRunningError({ baseDir: config.baseDir });
    }
    const origin = runtimeState.value.origin;
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const issued = yield* Effect.acquireRelease(
      environmentAuth.issueMcpClientSession({
        label: "t3 labservant cli",
        access: "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      }),
      (session) =>
        environmentAuth.revokeSession(session.sessionId).pipe(Effect.ignore({ log: true })),
    );
    const session = yield* mcpToolSession({
      endpoint: new URL("/mcp/labservant", origin).href,
      authorization: `Bearer ${issued.token}`,
      clientName: "t3-labservant-cli",
    }).pipe(Effect.mapError((cause) => new ThreadServerUnreachableError({ origin, cause })));
    return yield* run(makeTools(session, origin));
  }).pipe(
    Effect.scoped,
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
      ),
    ),
  );
});

// ── Text, ported from LS Manager's cli/main.ts ───────────────────────────────

const label = (value: string | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
const bytes = (value: number) =>
  value < 1e9 ? `${Math.round(value / 1e6)} MB` : `${(value / 1e9).toFixed(1)} GB`;
const elapsed = (start: string, end: string | undefined, nowMillis: number) => {
  const seconds = Math.max(
    0,
    Math.floor(((end === undefined ? nowMillis : Date.parse(end)) - Date.parse(start)) / 1000),
  );
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
};
const isActive = (job: LabServantJobSummary) => job.status === "queued" || job.status === "running";
const newestFirst = <T extends { readonly createdAt: string }>(items: ReadonlyArray<T>) =>
  items.toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

const gitSummary = (git: LabServantGitSummary | undefined) => {
  if (git === undefined) return "Git status unavailable";
  if (git.error !== undefined) return git.error;
  const parts = [
    git.branch ?? "detached",
    git.changedFiles ? `${git.changedFiles} changed` : "clean",
  ];
  if (git.ahead !== null) parts.push(`${git.ahead} ahead, ${git.behind ?? 0} behind master`);
  if (git.upstream && (git.upstream.ahead || git.upstream.behind)) {
    parts.push(`${git.upstream.ahead} to push, ${git.upstream.behind} to pull`);
  }
  return parts.join(" · ");
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const healthSummary = (health: LabServantHealthSummary | undefined) =>
  health === undefined
    ? "Health not checked yet"
    : [
        health.pendingMigrations
          ? `${plural(health.pendingMigrations, "pending migration")}`
          : "migrations up to date",
        health.unknownMigrations
          ? `${plural(health.unknownMigrations, "migration")} from other commits`
          : "",
        health.errorsLastHour
          ? `${health.errorsLastHour} errors in the last hour`
          : "no recent errors",
        health.vite ? `Vite ${health.vite}` : "built assets",
        health.envMissing ? `${health.envMissing} .env keys missing` : "",
      ]
        .filter(Boolean)
        .join(" · ");

const jobLines = (job: LabServantJobSummary) =>
  `${job.id}  ${job.status}  ${job.title}${job.summary ? `\n  ${label(job.summary)}` : ""}${
    job.error ? `\n  ${label(job.error)}` : ""
  }`;

// ── Jobs ─────────────────────────────────────────────────────────────────────

const lastLine = (text: string | undefined) => (text ?? "").trimEnd().split("\n").at(-1) ?? "";

/** Only `done` is success; a commit test also needs its `PASS <sha>` last line. */
const succeeded = (job: LabServantJobDetail, commitTest: boolean) => {
  const verdict = lastLine(job.summary);
  return (
    job.status === "done" &&
    !verdict.startsWith("FAIL") &&
    (!(commitTest || job.kind === "test-commit") || verdict.startsWith("PASS"))
  );
};

const follow = Effect.fn("cli.labservant.follow")(function* (
  tools: LabServantTools,
  reference: string,
  options: {
    readonly json: boolean;
    readonly timeoutSeconds: number;
    readonly commitTest: boolean;
  },
) {
  const deadline = (yield* Clock.currentTimeMillis) + options.timeoutSeconds * 1000;
  let jobId = reference;
  let printedSteps = 0;
  let previousDetail = "";
  while (true) {
    const remaining = Math.ceil((deadline - (yield* Clock.currentTimeMillis)) / 1000);
    const { job } = yield* tools.call("job_wait", {
      jobId,
      timeoutSeconds: Math.max(1, Math.min(remaining, WAIT_SLICE_SECONDS)),
    });
    jobId = job.id;
    const finished = !isActive(job);
    let detail: LabServantJobDetail | undefined;
    if (finished || (!options.json && job.stepCount > printedSteps)) {
      detail = (yield* tools.call("job", { jobId })).job;
    }
    if (!options.json && detail !== undefined) {
      for (const step of detail.steps.slice(printedSteps)) yield* Console.log(`  ${step.message}`);
      printedSteps = detail.steps.length;
    }
    const stepDetail = job.currentStep?.detail ?? "";
    if (!options.json && !finished && stepDetail !== "" && stepDetail !== previousDetail) {
      yield* Console.log(`    ${label(stepDetail)}`);
    }
    previousDetail = stepDetail;
    if (finished && detail !== undefined) {
      if (options.json) {
        yield* printJson(detail);
      } else {
        // Optional steps can fail while the job still succeeds; never let that pass silently.
        const warnings =
          detail.status === "done"
            ? detail.steps
                .filter((step) => step.status === "failed")
                .map(
                  (step) =>
                    `\nWarning: step "${step.message}" failed; see t3 labservant job ${detail.id} --output`,
                )
                .join("")
            : "";
        const now = yield* Clock.currentTimeMillis;
        yield* Console.log(
          `${detail.status}: ${detail.title} · ${elapsed(detail.startedAt ?? detail.createdAt, detail.finishedAt, now)}${
            detail.summary ? `\n${detail.summary}` : ""
          }${detail.error ? `\n${detail.error}` : ""}${warnings}`,
        );
      }
      if (!succeeded(detail, options.commitTest)) {
        return yield* new LabServantJobNotDoneError({ jobId, status: detail.status });
      }
      return;
    }
    if ((yield* Clock.currentTimeMillis) >= deadline) {
      return yield* new LabServantCliError({
        detail: `Job ${jobId} is still ${job.status}. Use t3 labservant wait ${jobId} to continue watching.`,
      });
    }
  }
});

const waitFlag = Flag.Boolean("wait").pipe(
  Flag.withDescription('Follow the job until it ends. Exits 1 unless it ends "done".'),
  Flag.withDefault(false),
);
const timeoutFlag = Flag.Int("timeout").pipe(
  Flag.withDescription(
    `Give up waiting after this many seconds (1–${MAX_WAIT_SECONDS}, default ${DEFAULT_WAIT_SECONDS}).`,
  ),
  Flag.optional,
);
const readFlags = { ...projectLocationFlags, json: jsonFlag };
const jobFlags = { ...readFlags, wait: waitFlag, timeout: timeoutFlag };

interface JobFlags {
  readonly json: boolean;
  readonly wait: boolean;
  readonly timeout: Option.Option<number>;
}

const timeoutSeconds = (timeout: Option.Option<number>, waiting: boolean) => {
  if (Option.isSome(timeout) && !waiting) {
    return Effect.fail(new ThreadUsageError({ detail: "--timeout needs --wait." }));
  }
  const seconds = Option.getOrElse(timeout, () => DEFAULT_WAIT_SECONDS);
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= MAX_WAIT_SECONDS
    ? Effect.succeed(seconds)
    : Effect.fail(
        new ThreadUsageError({ detail: `--timeout must be 1–${MAX_WAIT_SECONDS} seconds.` }),
      );
};

/** Prints an accepted job, or follows it with --wait. */
const accepted = Effect.fn("cli.labservant.accepted")(function* (
  tools: LabServantTools,
  job: LabServantJobSummary,
  flags: JobFlags,
  commitTest = false,
) {
  if (flags.wait) {
    return yield* follow(tools, job.id, {
      json: flags.json,
      timeoutSeconds: yield* timeoutSeconds(flags.timeout, true),
      commitTest,
    });
  }
  if (flags.json) return yield* printJson(job);
  yield* Console.log(`Queued ${job.title}\nJob: ${job.id}\nFollow: t3 labservant wait ${job.id}`);
});

/** A tool result that is either a job to accept or something already finished. */
const acceptedResult = Effect.fn("cli.labservant.acceptedResult")(function* (
  tools: LabServantTools,
  result: LabServantActionResult,
  flags: JobFlags,
  text: string,
) {
  if (result._tag === "job") return yield* accepted(tools, result.job, flags);
  yield* flags.json ? printJson(result) : Console.log(text);
});

/**
 * Validates flags before signing in, then runs the command against the server's
 * LabServant tools and reports failures the way scripts expect.
 */
const withTools = <A, E, R>(
  flags: { readonly baseDir: Option.Option<string>; readonly json: boolean },
  run: (tools: LabServantTools) => Effect.Effect<A, E, R>,
  validate: Effect.Effect<void, ThreadUsageError> = Effect.void,
) => validate.pipe(Effect.andThen(withLabServantTools(flags, run)), report(flags.json));

const validateJob = (flags: JobFlags) => Effect.asVoid(timeoutSeconds(flags.timeout, flags.wait));

const usage = (detail: string) => Effect.fail(new ThreadUsageError({ detail }));

const environmentArgument = Argument.String("env").pipe(
  Argument.withDescription("A city (ghent), a full name (labservant.ghent) or an environment id."),
);
const targetArgument = Argument.String("env").pipe(
  Argument.withDescription(
    'A city (ghent), a full name (labservant.ghent), an environment id, or "source".',
  ),
);
const jobArgument = Argument.String("job").pipe(
  Argument.withDescription("A job id, or its first six or more characters."),
);
const confirmFlag = Flag.String("confirm").pipe(
  Flag.withDescription(
    "The environment's full name. The CLI can't discard data for now: run this from the LabServant panel in T3 Code.",
  ),
  Flag.optional,
);

// ── Read state ───────────────────────────────────────────────────────────────

const statusCommand = Command.make("status", readFlags).pipe(
  Command.withDescription("Source, environments, active jobs and blockers."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.status")(function* (tools) {
        const snapshot = yield* tools.call("status", {});
        if (!snapshot.enabled) {
          return yield* flags.json
            ? printJson(snapshot)
            : Console.log("LabServant is turned off. Turn it on in Settings → Labs.");
        }
        const environments = snapshot.environments;
        const counts = {
          ready: environments.filter((env) => env.status === "ready").length,
          creating: environments.filter((env) => env.status === "creating").length,
          failed: environments.filter((env) => env.status === "failed").length,
          removing: environments.filter((env) => env.status === "removing").length,
        };
        const activeJobs = snapshot.jobs.filter(isActive);
        const devProcesses = environments.filter(
          (env) =>
            env.dev !== undefined && ["running", "starting", "restarting"].includes(env.dev.status),
        ).length;
        const sourceGit = snapshot.source.git;
        const blockers = [
          ...(snapshot.configured.ok
            ? []
            : [snapshot.configured.problem ?? "LabServant isn't set up yet."]),
          ...(snapshot.source.ready ? [] : ["Source setup is incomplete."]),
          ...(sourceGit?.branch && sourceGit.branch !== "master"
            ? ["Source checkout is not on master."]
            : []),
          ...(sourceGit?.changedFiles ? ["Source checkout has uncommitted changes."] : []),
          ...(snapshot.capabilities.mysqlClient ? [] : ["The mysql client is unavailable."]),
          ...(snapshot.capabilities.herd ? [] : ["Herd is unavailable."]),
        ];
        if (flags.json) {
          return yield* printJson({
            enabled: true,
            configured: snapshot.configured,
            capabilities: snapshot.capabilities,
            importNeeded: snapshot.importNeeded,
            source: snapshot.source,
            counts,
            activeJobs,
            devProcesses,
            blockers,
          });
        }
        yield* Console.log(
          [
            `Source: ${gitSummary(sourceGit)} · ${snapshot.source.path}`,
            `Environments: ${counts.ready} ready, ${counts.creating} creating, ${counts.failed} need attention, ${counts.removing} removing`,
            `Dev processes: ${devProcesses} running`,
            `Active jobs: ${activeJobs.length}${activeJobs
              .map((job) => `\n  ${job.id} ${job.title} (${job.status})`)
              .join("")}`,
            ...(snapshot.importNeeded
              ? ["Nothing imported yet: t3 labservant import --from <LS Manager state.json>"]
              : []),
            ...blockers.map((problem) => `Blocker: ${problem}`),
          ].join("\n"),
        );
      }),
    ),
  ),
);

const environmentLines = (env: LabServantEnvironment) =>
  `${env.name}  ${env.status}  ${env.client}  ${gitSummary(env.git)}\n  ${healthSummary(env.health)}\n  ${env.path}`;

const listCommand = Command.make("list", readFlags).pipe(
  Command.withDescription("Managed environments with Git and health, newest first."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.list")(function* (tools) {
        const environments = newestFirst((yield* tools.call("environments", {})).environments);
        if (flags.json) return yield* printJson(environments);
        yield* Console.log(
          environments.map(environmentLines).join("\n") || "No managed environments.",
        );
      }),
    ),
  ),
);

const showCommand = Command.make("show", { ...readFlags, environment: environmentArgument }).pipe(
  Command.withDescription("Checkout, databases, Git, health and latest job."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.show")(function* (tools) {
        const { environment: env } = yield* tools.call("environment_show", {
          environment: flags.environment,
        });
        const { jobs } = yield* tools.call("jobs", { environment: env.id, limit: 50 });
        const latestJob = newestFirst(jobs)[0] ?? null;
        if (flags.json) return yield* printJson({ ...env, latestJob });
        yield* Console.log(
          [
            `${env.name} · ${env.status} · ${env.client}`,
            `Checkout: ${env.path}`,
            `Git: ${gitSummary(env.git)}`,
            `Health: ${healthSummary(env.health)}`,
            `Application DB: ${env.database}`,
            `Test DB: ${env.testDatabase}`,
            `Site: ${env.siteUrl ?? "not linked"}`,
            `Copy: ${env.cloneProfile}`,
            env.otherOwnedDatabases.length
              ? `Other owned DBs: ${env.otherOwnedDatabases.join(", ")}`
              : "",
            env.recovery ? `Recovery: ${env.recovery.reason}` : "",
            latestJob
              ? `Latest job: ${latestJob.id} · ${latestJob.status}${latestJob.error ? ` · ${latestJob.error}` : ""}`
              : "",
          ]
            .filter(Boolean)
            .join("\n"),
        );
      }),
    ),
  ),
);

const clientsCommand = Command.make("clients", readFlags).pipe(
  Command.withDescription("Client databases and copy sizes."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.clients")(function* (tools) {
        const result = yield* tools.call("clients", {});
        if (flags.json) return yield* printJson(result);
        yield* Console.log(
          [
            `Free disk: ${result.freeBytes === null ? "unknown" : bytes(result.freeBytes)}`,
            ...result.clients.map(
              (client) =>
                `${client.name}  ${client.available ? "available" : "unavailable"}  ${bytes(client.bytes)}${
                  client.telemetryBytes ? ` (${bytes(client.telemetryBytes)} Telescope)` : ""
                }`,
            ),
          ].join("\n"),
        );
      }),
    ),
  ),
);

const branchesCommand = Command.make("branches", {
  ...readFlags,
  refresh: Flag.Boolean("refresh").pipe(
    Flag.withDescription("Fetch from GitHub first."),
    Flag.withDefault(false),
  ),
  search: Flag.String("search").pipe(
    Flag.withDescription("Only branches whose name contains this."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Remote branches, newest first."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.branches")(function* (tools) {
        const { branches } = yield* tools.call("branches", {
          ...(flags.refresh ? { refresh: true } : {}),
          ...(Option.isSome(flags.search) ? { search: flags.search.value } : {}),
        });
        if (flags.json) return yield* printJson(branches);
        yield* Console.log(
          branches
            .map((branch) => `${branch.name}  ${branch.date.slice(0, 10)}  ${branch.author}`)
            .join("\n") || "No matching branches.",
        );
      }),
    ),
  ),
);

const healthCommand = Command.make("health", { ...readFlags, environment: targetArgument }).pipe(
  Command.withDescription("Check pending migrations, errors, Vite and .env drift now."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.health")(function* (tools) {
        const { health } = yield* tools.call("environment_health", {
          environment: flags.environment,
        });
        if (flags.json) return yield* printJson(health);
        yield* Console.log(
          `${flags.environment}: ${healthSummary(health)}${
            health.unknownNames.length
              ? `\nFrom other commits (in the database, not in this checkout): ${health.unknownNames.join(", ")}`
              : ""
          }${health.problems.length ? `\nProblems: ${health.problems.join(" ")}` : ""}`,
        );
      }),
    ),
  ),
);

const jobsCommand = Command.make("jobs", {
  ...readFlags,
  environment: targetArgument.pipe(Argument.optional),
  limit: Flag.Int("limit").pipe(
    Flag.withDescription("How many jobs (1–50, default 10)."),
    Flag.withDefault(10),
  ),
}).pipe(
  Command.withDescription("Recent jobs, newest first."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.jobs")(function* (tools) {
        const { jobs } = yield* tools.call("jobs", {
          limit: flags.limit,
          ...(Option.isSome(flags.environment) ? { environment: flags.environment.value } : {}),
        });
        const listed = newestFirst(jobs).slice(0, flags.limit);
        if (flags.json) return yield* printJson(listed);
        yield* Console.log(listed.map(jobLines).join("\n") || "No jobs.");
      }),
      Number.isInteger(flags.limit) && flags.limit >= 1 && flags.limit <= 50
        ? Effect.void
        : usage("--limit must be 1–50."),
    ),
  ),
);

const jobCommand = Command.make("job", {
  ...readFlags,
  job: jobArgument,
  output: Flag.Boolean("output").pipe(
    Flag.withDescription("Add each step's command output (its last 64 KB)."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("A job's steps, error and optional command output."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.job")(function* (tools) {
        const { job } = yield* tools.call("job", {
          jobId: flags.job,
          ...(flags.output ? { output: true } : {}),
        });
        if (flags.json) return yield* printJson(job);
        const now = yield* Clock.currentTimeMillis;
        yield* Console.log(
          [
            `${job.id} · ${job.status} · ${job.title}`,
            ...job.steps.flatMap((step, index) => [
              `  ${step.status} ${step.message}${step.finishedAt ? ` (${elapsed(step.time, step.finishedAt, now)})` : ""}`,
              ...(job.currentStep?.index === index && job.currentStep.detail
                ? [`    ${label(job.currentStep.detail)}`]
                : []),
              ...(flags.output && step.output ? [step.output.trimEnd()] : []),
            ]),
            ...(job.summary ? [`Result: ${job.summary}`] : []),
            ...(job.error ? [`Error: ${job.error}`] : []),
          ].join("\n"),
        );
      }),
    ),
  ),
);

const waitCommand = Command.make("wait", {
  ...readFlags,
  job: jobArgument,
  timeout: timeoutFlag,
}).pipe(
  Command.withDescription('Follow a job until it ends. Exits 1 unless it ends "done".'),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.wait")(function* (tools) {
        yield* follow(tools, flags.job, {
          json: flags.json,
          timeoutSeconds: yield* timeoutSeconds(flags.timeout, true),
          commitTest: false,
        });
      }),
      Effect.asVoid(timeoutSeconds(flags.timeout, true)),
    ),
  ),
);

const logsCommand = Command.make("logs", {
  ...readFlags,
  environment: targetArgument,
  file: Flag.String("file").pipe(
    Flag.withDescription("A log under storage/logs or application/logs."),
    Flag.optional,
  ),
  errors: Flag.Boolean("errors").pipe(
    Flag.withDescription("Errors only."),
    Flag.withDefault(false),
  ),
  limit: Flag.Int("limit").pipe(
    Flag.withDescription("How many entries (1–200, default 20)."),
    Flag.withDefault(20),
  ),
}).pipe(
  Command.withDescription("Laravel and legacy log entries, newest last."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.logs")(function* (tools) {
        const { file, files, entries } = yield* tools.call("logs", {
          environment: flags.environment,
          limit: flags.limit,
          ...(Option.isSome(flags.file) ? { file: flags.file.value } : {}),
          ...(flags.errors ? { errors: true } : {}),
        });
        if (flags.json) return yield* printJson({ file, files, entries });
        if (file === null) return yield* Console.log("This checkout has no log files.");
        yield* Console.log(
          [
            file,
            ...entries.map((entry) => `${entry.time} ${entry.level} ${label(entry.message)}`),
          ].join("\n"),
        );
      }),
      Number.isInteger(flags.limit) && flags.limit >= 1 && flags.limit <= 200
        ? Effect.void
        : usage("--limit must be 1–200."),
    ),
  ),
);

const tasksCommand = Command.make("tasks", readFlags).pipe(
  Command.withDescription("Built-in task ids for `t3 labservant task`."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.tasks")(function* (tools) {
        const { tasks } = yield* tools.call("tasks", {});
        if (flags.json) return yield* printJson(tasks);
        yield* Console.log(
          tasks
            .map((task) => `${task.id.padEnd(16)} ${task.label}: ${task.description}`)
            .join("\n"),
        );
      }),
    ),
  ),
);

// ── Change state ─────────────────────────────────────────────────────────────

const createCommand = Command.make("create", {
  ...jobFlags,
  city: Argument.String("city").pipe(
    Argument.withDescription("A city such as haarlem, or labservant.haarlem."),
  ),
  client: Flag.String("client").pipe(Flag.withDescription("The client database to copy.")),
  branch: Flag.String("branch").pipe(
    Flag.withDescription(
      "Defaults to master; a branch GitHub doesn't have is created from master.",
    ),
    Flag.optional,
  ),
  profile: Flag.Literals("profile", ["development", "full"]).pipe(
    Flag.withDescription("How much data to copy. Defaults to the LabServant setting."),
    Flag.optional,
  ),
  start: Flag.Boolean("start").pipe(
    Flag.withDescription("Start the dev stack when setup finishes."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Create labservant.<city> with its own checkout, site and databases."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.create")(function* (tools) {
        const { job } = yield* tools.call("environment_create", {
          name: canonicalEnvironmentName(flags.city),
          client: flags.client,
          ...(Option.isSome(flags.branch) ? { branch: flags.branch.value } : {}),
          ...(Option.isSome(flags.profile) ? { profile: flags.profile.value } : {}),
          ...(flags.start ? { start: true } : {}),
        });
        yield* accepted(tools, job, flags);
      }),
      validateJob(flags).pipe(
        Effect.andThen(
          Effect.try({
            try: () => void canonicalEnvironmentName(flags.city),
            catch: (error) =>
              new ThreadUsageError({
                detail: error instanceof Error ? error.message : String(error),
              }),
          }),
        ),
      ),
    ),
  ),
);

const sourceUpdateCommand = Command.make("update", jobFlags).pipe(
  Command.withDescription("Fast-forward the source checkout's master and migrate its database."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.sourceUpdate")(function* (tools) {
        const { job } = yield* tools.call("source_update", {});
        yield* accepted(tools, job, flags);
      }),
      validateJob(flags),
    ),
  ),
);

const sourceCommand = Command.make("source").pipe(
  Command.withDescription("The source checkout environments are created from."),
  Command.withSubcommands([sourceUpdateCommand]),
);

const testCommand = Command.make("test", {
  ...jobFlags,
  environment: targetArgument,
  targets: Argument.String("filter | tests/…Test.php").pipe(
    Argument.withDescription(
      "A test filter or one test file; with --commit, any number of test files.",
    ),
    Argument.variadic(),
  ),
  commit: Flag.String("commit").pipe(
    Flag.withDescription(
      "Test this commit detached on master, then return to master. Ends with PASS or FAIL; no files or filter runs the default set.",
    ),
    Flag.optional,
  ),
  filter: Flag.String("filter").pipe(
    Flag.withDescription("With --commit: only tests matching this."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Run tests on the environment's own test database."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.test")(function* (tools) {
        if (Option.isSome(flags.commit)) {
          const { job } = yield* tools.call("test_commit", {
            environment: flags.environment,
            commit: flags.commit.value,
            files: flags.targets,
            ...(Option.isSome(flags.filter) ? { filter: flags.filter.value } : {}),
          });
          return yield* accepted(tools, job, flags, true);
        }
        const target = flags.targets[0]!;
        const { job } = yield* tools.call("test", {
          environment: flags.environment,
          ...(TEST_FILE.test(target) ? { path: target } : { filter: target }),
        });
        yield* accepted(tools, job, flags);
      }),
      validateJob(flags).pipe(
        Effect.andThen(() => {
          if (Option.isSome(flags.commit)) {
            const bad = flags.targets.find((file) => !TEST_FILE.test(file));
            return bad === undefined
              ? Effect.void
              : usage(`${bad} is not a test file; name files under tests/ or use --filter.`);
          }
          if (Option.isSome(flags.filter)) {
            return usage("--filter needs --commit; otherwise pass the filter as the argument.");
          }
          return flags.targets.length === 1
            ? Effect.void
            : usage("Use t3 labservant test <env> <filter | tests/…Test.php>.");
        }),
      ),
    ),
  ),
);

const taskCommand = Command.make("task", {
  ...jobFlags,
  environment: targetArgument,
  task: Argument.String("task").pipe(Argument.withDescription("See t3 labservant tasks.")),
}).pipe(
  Command.withDescription("Start a built-in task."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.task")(function* (tools) {
        const { job } = yield* tools.call("task_run", {
          environment: flags.environment,
          taskId: flags.task,
        });
        yield* accepted(tools, job, flags);
      }),
      validateJob(flags),
    ),
  ),
);

/** Joins arguments back into one command line the server splits without a shell. */
const shellQuote = (args: ReadonlyArray<string>) =>
  args
    .map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`))
    .join(" ");

const runCommand = Command.make("run", {
  ...jobFlags,
  environment: targetArgument,
  args: Argument.String("artisan command").pipe(
    Argument.withDescription(
      "Put -- before artisan options: t3 labservant run ghent -- route:list --path=api",
    ),
    Argument.variadic({ min: 1 }),
  ),
  confirm: confirmFlag,
}).pipe(
  Command.withDescription(
    "Run php artisan in the environment. Data-discarding commands are refused here: use the LabServant panel.",
  ),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.run")(function* (tools) {
        const { job } = yield* tools.call("artisan", {
          environment: flags.environment,
          args: shellQuote(flags.args),
          ...(Option.isSome(flags.confirm) ? { confirm: flags.confirm.value } : {}),
        });
        yield* accepted(tools, job, flags);
      }),
      validateJob(flags),
    ),
  ),
);

const composerCommand = Command.make("composer", {
  ...jobFlags,
  environment: targetArgument,
  script: Argument.String("script").pipe(
    Argument.withDescription("One of the project's composer scripts."),
  ),
  confirm: confirmFlag,
}).pipe(
  Command.withDescription(
    "Run a project composer script. Scripts that wipe a database are refused here: use the LabServant panel.",
  ),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.composer")(function* (tools) {
        const { job } = yield* tools.call("composer", {
          environment: flags.environment,
          script: flags.script,
          ...(Option.isSome(flags.confirm) ? { confirm: flags.confirm.value } : {}),
        });
        yield* accepted(tools, job, flags);
      }),
      validateJob(flags),
    ),
  ),
);

const gitCommand = Command.make("git", {
  ...jobFlags,
  environment: environmentArgument,
  op: Argument.Literals("action", LabServantGitOp.literals).pipe(
    Argument.withDescription(
      "fetch, pull, merge-master, switch <branch>, checkout <branch | sha> (detached, for a browser check) or master.",
    ),
  ),
  ref: Argument.String("branch | sha").pipe(Argument.optional),
  create: Flag.Boolean("create").pipe(
    Flag.withDescription("With switch: create the branch from master."),
    Flag.withDefault(false),
  ),
  noMigrate: Flag.Boolean("no-migrate").pipe(
    Flag.withDescription("Don't run new migrations afterwards."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Git in an environment; refuses uncommitted changes."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.git")(function* (tools) {
        const ref = Option.getOrUndefined(flags.ref);
        const { job } = yield* tools.call("git", {
          environment: flags.environment,
          op: flags.op,
          ...(flags.op === "switch" && ref !== undefined ? { branch: ref } : {}),
          ...(flags.op === "checkout" && ref !== undefined ? { ref } : {}),
          create: flags.create,
          migrate: !flags.noMigrate,
        });
        yield* accepted(tools, job, flags);
      }),
      validateJob(flags).pipe(
        Effect.andThen(() => {
          if (flags.op === "switch" && Option.isNone(flags.ref)) {
            return usage("git switch needs a branch.");
          }
          if (flags.op === "checkout" && Option.isNone(flags.ref)) {
            return usage("git checkout needs a branch or commit SHA.");
          }
          if (flags.op !== "switch" && flags.op !== "checkout" && Option.isSome(flags.ref)) {
            return usage(`git ${flags.op} takes no branch or commit.`);
          }
          if (flags.create && flags.op !== "switch") {
            return usage("--create is only valid for switch.");
          }
          return Effect.void;
        }),
      ),
    ),
  ),
);

const MAINTENANCE = [
  "migrate",
  "clear-config",
  "dump-autoload",
  "resume",
  "stable-database",
] as const;
const DESTRUCTIVE = ["reset-tests", "switch-client", "remove"] as const;
const isMaintenance = (action: string): action is (typeof MAINTENANCE)[number] =>
  (MAINTENANCE as ReadonlyArray<string>).includes(action);

const envCommand = Command.make("env", {
  ...jobFlags,
  environment: targetArgument,
  action: Argument.Literals("action", [...MAINTENANCE, ...DESTRUCTIVE]).pipe(
    Argument.withDescription(
      "migrate, clear-config, dump-autoload, resume, stable-database; reset-tests, switch-client and remove are refused here: use the LabServant panel.",
    ),
  ),
  client: Flag.String("client").pipe(
    Flag.withDescription("With switch-client: the client to copy."),
    Flag.optional,
  ),
  profile: Flag.Literals("profile", ["development", "full"]).pipe(
    Flag.withDescription("With switch-client: how much data to copy."),
    Flag.optional,
  ),
  confirm: confirmFlag,
}).pipe(
  Command.withDescription("Maintain an environment."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.env")(function* (tools) {
        const environment = flags.environment;
        const confirm = Option.getOrElse(flags.confirm, () => "");
        const action = flags.action;
        const result = isMaintenance(action)
          ? yield* tools.call("environment_maintain", { environment, action })
          : action === "reset-tests"
            ? yield* tools.call("test_database_reset", { environment, confirm })
            : action === "remove"
              ? yield* tools.call("environment_remove", { environment, confirm })
              : yield* tools.call("client_switch", {
                  environment,
                  client: Option.getOrElse(flags.client, () => ""),
                  confirm,
                  ...(Option.isSome(flags.profile) ? { profile: flags.profile.value } : {}),
                });
        yield* accepted(tools, result.job, flags);
      }),
      validateJob(flags).pipe(
        Effect.andThen(() => {
          const switching = flags.action === "switch-client";
          if (switching && Option.isNone(flags.client)) {
            return usage("switch-client needs --client.");
          }
          if (!switching && Option.isSome(flags.client)) {
            return usage("--client is only valid for switch-client.");
          }
          if (!switching && Option.isSome(flags.profile)) {
            return usage("--profile is only valid for switch-client.");
          }
          if (isMaintenance(flags.action) && Option.isSome(flags.confirm)) {
            return usage("--confirm is not used for this action.");
          }
          return Effect.void;
        }),
      ),
    ),
  ),
);

const stopCommand = Command.make("stop", { ...readFlags, job: jobArgument }).pipe(
  Command.withDescription("Stop a job: tests stop at once, setup after its current step."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.stop")(function* (tools) {
        const { job } = yield* tools.call("job_stop", { jobId: flags.job });
        if (flags.json) return yield* printJson(job);
        yield* Console.log(
          `Stop requested for ${job.title}.${job.interruptible ? "" : " The current step will finish first."}`,
        );
      }),
    ),
  ),
);

// ── Other ────────────────────────────────────────────────────────────────────

const devCommand = Command.make("dev", {
  ...jobFlags,
  environment: environmentArgument,
  op: Argument.Literals("action", ["start", "stop", "restart", "status"]).pipe(
    Argument.withDefault("status"),
  ),
}).pipe(
  Command.withDescription("Start, stop or restart php artisan dev, or show its status."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.dev")(function* (tools) {
        if (flags.op === "status") {
          const { environment: env } = yield* tools.call("environment_show", {
            environment: flags.environment,
          });
          if (flags.json) return yield* printJson({ dev: env.dev ?? null });
          return yield* Console.log(
            env.dev === undefined
              ? "No development processes."
              : `Dev stack: ${env.dev.status}${
                  env.dev.externalProcesses
                    ? ` · ${plural(env.dev.externalProcesses, "outside process")}`
                    : ""
                }`,
          );
        }
        const result = yield* tools.call("dev_stack", {
          environment: flags.environment,
          op: flags.op,
        });
        yield* acceptedResult(tools, result, flags, `Dev stack ${flags.op} requested.`);
      }),
      validateJob(flags),
    ),
  ),
);

const loginCommand = Command.make("login", {
  ...readFlags,
  environment: environmentArgument,
  open: Flag.Boolean("open").pipe(
    Flag.withDescription("Open the link in the system browser."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("A signed login link for the admin user (anonymized password: string)."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.login")(function* (tools) {
        const result = yield* tools.call("login_link", { environment: flags.environment });
        // The link comes first, so a browser that won't open still leaves it usable.
        yield* flags.json ? printJson(result) : Console.log(result.url);
        if (flags.open) {
          yield* ExternalLauncher.ExternalLauncher.use((launcher) =>
            launcher.launchBrowser(result.url),
          ).pipe(
            Effect.provide(ExternalLauncher.layer),
            Effect.mapError(
              (cause) =>
                new LabServantCliError({ detail: `Couldn't open the browser: ${cause.message}` }),
            ),
          );
        }
      }),
    ),
  ),
);

const OPEN_DESTINATION_NAMES = {
  finder: "Finder",
  tableplus: "TablePlus",
  site: "the preferred browser",
  login: "the preferred browser",
} as const;

const openCommand = Command.make("open", {
  ...readFlags,
  environment: targetArgument,
  app: Argument.Literals("app", LabServantOpenDestination.literals),
}).pipe(
  Command.withDescription(
    "Open on the server's Mac. Use finder for the checkout or tableplus for its database. For an environment, use site for its linked site or login for a signed login page. Both open in the preferred browser.",
  ),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.open")(function* (tools) {
        const result = yield* tools.call("open_on_host", {
          environment: flags.environment,
          app: flags.app,
        });
        yield* flags.json
          ? printJson(result)
          : Console.log(`Opened ${flags.environment} in ${OPEN_DESTINATION_NAMES[flags.app]}.`);
      }),
    ),
  ),
);

const importCommand = Command.make("import", {
  ...readFlags,
  from: Flag.String("from").pipe(Flag.withDescription("LS Manager's state.json."), Flag.optional),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("List what would be imported and any path mismatches."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Adopt LS Manager's environments and finished jobs."),
  Command.withHandler((flags) =>
    withTools(
      flags,
      Effect.fn("cli.labservant.import")(function* (tools) {
        const result = yield* tools.call("import", {
          ...(Option.isSome(flags.from) ? { stateFile: flags.from.value } : {}),
          dryRun: flags.dryRun,
        });
        if (flags.json || result._tag !== "import") return yield* printJson(result);
        const report = result.report;
        yield* Console.log(
          [
            `${report.dryRun ? "Would import" : report.imported ? "Imported" : "Did not import"} ${plural(report.environments, "environment")} and ${plural(report.jobs, "job")} from ${report.stateFile} (version ${report.version}).`,
            ...report.mismatches.map(
              (mismatch) =>
                `Path mismatch: ${mismatch.name} is at ${mismatch.path}, expected ${mismatch.expected}`,
            ),
            ...(report.failedMarkers.length
              ? [
                  `Missing or wrong markers (imported as failed): ${report.failedMarkers.join(", ")}`,
                ]
              : []),
            ...(report.settings.length ? [`Settings copied: ${report.settings.join(", ")}`] : []),
          ].join("\n"),
        );
      }),
      Option.isSome(flags.from)
        ? Effect.void
        : usage("Pass --from with LS Manager's state.json. The LabServant panel finds it for you."),
    ),
  ),
);

export const labservantCommand = Command.make("labservant").pipe(
  Command.withDescription(
    'Control LabServant environments on the running server. Add --json for machine output; with --wait only "done" is success.',
  ),
  Command.withSubcommands([
    statusCommand,
    listCommand,
    showCommand,
    clientsCommand,
    branchesCommand,
    healthCommand,
    jobsCommand,
    jobCommand,
    waitCommand,
    logsCommand,
    tasksCommand,
    createCommand,
    sourceCommand,
    testCommand,
    taskCommand,
    runCommand,
    composerCommand,
    gitCommand,
    envCommand,
    stopCommand,
    devCommand,
    loginCommand,
    openCommand,
    importCommand,
  ]),
);
