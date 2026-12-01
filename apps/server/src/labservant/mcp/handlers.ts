import {
  LABSERVANT_SOURCE_TARGET,
  type LabServantAction,
  type LabServantActionResult,
  type LabServantEnabledSnapshot,
  type LabServantEnvironment,
  type LabServantQuery,
  type LabServantQueryResult,
  LabServantRefusal,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { McpSchema } from "effect/ai";

import * as McpClientInput from "../../mcp/McpClientInput.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { isLiveCallerShell } from "../../mcp/threadAccess.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as LabServant from "../LabServant.ts";
import * as LabServantJobs from "../LabServantJobs.ts";
import { LabServantToolkit } from "./tools.ts";

const APPROVAL_KEY = "labservant-destructive";
const APPROVAL_TTL = Duration.minutes(15);
const MAX_APPROVAL_RECORDS = 200;
const DEFAULT_WAIT = Duration.seconds(45);
const DEFAULT_JOBS = 20;
const DEFAULT_LOG_ENTRIES = 50;
// What askApproval appends to a sessionless client's state once the thread's session keeps the request.
const RECORDED_SUFFIX = / request=[0-9a-f-]{36}$/;

/**
 * Who may call: an outside client with full access and no link reaches every target; a thread
 * reaches only the environment (or `source`) its project's folder is.
 */
type Access =
  | { readonly _tag: "client"; readonly snapshot: LabServantEnabledSnapshot }
  | {
      readonly _tag: "thread";
      readonly snapshot: LabServantEnabledSnapshot;
      readonly thread: McpInvocationContext.McpThreadCaller;
      readonly target: string;
    };

/** A request this server asked, kept so a sessionless client's next call keeps its nonce (A6). */
interface ApprovalRecord {
  readonly caller: string;
  readonly tool: string;
  readonly operation: string;
  readonly expiresAt: number;
}

const encodeOperation = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const noAccess = new LabServantRefusal({ reason: "approval-unavailable" });
const outsideProject = new LabServantRefusal({ reason: "outside-project" });

const findEnvironment = (snapshot: LabServantEnabledSnapshot, value: string) =>
  snapshot.environments.find(
    (env) => env.id === value || env.name === value || env.name === `labservant.${value}`,
  );

type ResultOf<Tag extends LabServantActionResult["_tag"]> = Extract<
  LabServantActionResult,
  { readonly _tag: Tag }
>;
type QueryResultOf<Tag extends LabServantQueryResult["_tag"]> = Extract<
  LabServantQueryResult,
  { readonly _tag: Tag }
>;

const expectResult =
  <Tag extends LabServantActionResult["_tag"]>(tag: Tag) =>
  (result: LabServantActionResult) =>
    result._tag === tag
      ? Effect.succeed(result as ResultOf<Tag>)
      : Effect.die(`LabServant answered ${result._tag} where ${tag} was expected`);

export const layer = McpToolAccess.toLayer(
  LabServantToolkit,
  Effect.gen(function* () {
    const labservant = yield* LabServant.LabServant;
    const jobs = yield* LabServantJobs.LabServantJobs;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const projects = yield* ProjectService.ProjectService;
    const random = yield* SecureRandom.SecureRandom;
    const approvals = new Map<string, ApprovalRecord>();

    const access = Effect.fn("LabServantMcp.access")(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const snapshot = yield* labservant.snapshot;
      if (!snapshot.enabled) return yield* new LabServantRefusal({ reason: "disabled" });
      const thread = scope.thread;
      if (thread === undefined) {
        const client = scope.client;
        if (
          client === undefined ||
          client.linked === true ||
          McpInvocationContext.clientModeCeiling(client).runtimeMode !== "full-access"
        )
          return yield* noAccess;
        return { _tag: "client", snapshot } satisfies Access;
      }
      const shell = yield* threads
        .getThreadShell(thread.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (
        shell === null ||
        shell.deletedAt !== null ||
        !isLiveCallerShell(shell, thread.providerInstanceId)
      )
        return yield* noAccess;
      const project = yield* projects
        .getById(shell.projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(project)) return yield* outsideProject;
      const target = yield* labservant.matchProject(project.value.workspaceRoot);
      if (Option.isNone(target)) return yield* outsideProject;
      return { _tag: "thread", snapshot, thread, target: target.value } satisfies Access;
    });

    const allow = (caller: Access, target: string) =>
      caller._tag === "thread" && caller.target !== target
        ? Effect.fail(outsideProject)
        : Effect.succeed(target);

    /** The environment or `source` a tool names, resolved and checked against the caller. */
    const resolveTarget = Effect.fn("LabServantMcp.resolveTarget")(function* (
      caller: Access,
      value: string,
      options: { readonly environmentOnly?: boolean } = {},
    ) {
      if (value === LABSERVANT_SOURCE_TARGET && options.environmentOnly !== true)
        return { caller, target: yield* allow(caller, LABSERVANT_SOURCE_TARGET) };
      const env = findEnvironment(caller.snapshot, value);
      if (env === undefined) return yield* new LabServantRefusal({ reason: "not-found" });
      return { caller, target: yield* allow(caller, env.id), env };
    });

    const targetOf = (value: string, options?: { readonly environmentOnly?: boolean }) =>
      access().pipe(Effect.flatMap((caller) => resolveTarget(caller, value, options)));

    /** Creating environments and updating the source work on the source checkout. */
    const sourceWide = access().pipe(
      Effect.tap((caller) => allow(caller, LABSERVANT_SOURCE_TARGET)),
    );

    const query = <Tag extends LabServantQueryResult["_tag"]>(
      input: Extract<LabServantQuery, { readonly _tag: Tag }>,
    ) =>
      labservant
        .read(input)
        .pipe(
          Effect.flatMap((result) =>
            result._tag === input._tag
              ? Effect.succeed(result as QueryResultOf<Tag>)
              : Effect.die(`LabServant answered ${result._tag} where ${input._tag} was expected`),
          ),
        );

    const jobOf = Effect.fn("LabServantMcp.jobOf")(function* (jobId: string, output?: boolean) {
      const caller = yield* access();
      const { job } = yield* query({
        _tag: "job",
        jobId,
        ...(output === undefined ? {} : { output }),
      });
      yield* allow(caller, job.target);
      return { caller, job };
    });

    const rememberApproval = Effect.fn("LabServantMcp.rememberApproval")(function* (
      nonce: string,
      record: Omit<ApprovalRecord, "expiresAt">,
    ) {
      const now = yield* Clock.currentTimeMillis;
      for (const [kept, { expiresAt }] of approvals) if (expiresAt <= now) approvals.delete(kept);
      while (approvals.size >= MAX_APPROVAL_RECORDS) {
        const oldest = approvals.keys().next();
        if (oldest.done === true) break;
        approvals.delete(oldest.value);
      }
      approvals.set(nonce, { ...record, expiresAt: now + Duration.toMillis(APPROVAL_TTL) });
    });

    /** The nonce of this server's own open request when this call carries the client's reply to it. */
    const continuedNonce = Effect.fn("LabServantMcp.continuedNonce")(function* (
      prefix: string,
      record: Omit<ApprovalRecord, "expiresAt">,
    ) {
      const context = Option.getOrUndefined(
        yield* Effect.serviceOption(McpSchema.McpRequestContext),
      );
      const state = context?.requestState?.replace(RECORDED_SUFFIX, "");
      if (state === undefined || !state.startsWith(prefix)) return undefined;
      const nonce = state.slice(prefix.length);
      const kept = approvals.get(nonce);
      const now = yield* Clock.currentTimeMillis;
      return kept !== undefined &&
        kept.expiresAt > now &&
        kept.caller === record.caller &&
        kept.tool === record.tool &&
        kept.operation === record.operation
        ? nonce
        : undefined;
    });

    /**
     * Asks the person behind the thread's client, through T3's approval path. Only a thread with a
     * live MCP session can be asked, because that session keeps the request server-side and takes
     * the person's answer from T3's own approval card where the provider shows one (A6).
     */
    const approver =
      (
        thread: McpInvocationContext.McpThreadCaller,
        tool: string,
        action: LabServantAction,
        describe: (environmentName: string) => string,
      ) =>
      (request: LabServant.LabServantApprovalRequest) =>
        Effect.gen(function* () {
          const sessions = Option.getOrUndefined(
            yield* Effect.serviceOption(McpClientInput.McpClientInput),
          )?.sessions;
          const live = sessions === undefined ? undefined : yield* sessions.read(thread.threadId);
          if (live === undefined || live.providerSessionId !== thread.providerSessionId)
            return "unavailable" as const;
          const record = {
            caller: `${thread.threadId}\u0000${thread.providerSessionId}`,
            tool,
            // The typed name confirms; the approval is for everything else the action does.
            operation: encodeOperation(
              Object.fromEntries(Object.entries(action).filter(([key]) => key !== "confirm")),
            ),
          };
          const prefix = `${tool}:${request.environmentId}:`;
          const nonce = (yield* continuedNonce(prefix, record)) ?? (yield* random.uuidV4());
          yield* rememberApproval(nonce, record);
          const answer = yield* McpClientInput.askApproval({
            key: APPROVAL_KEY,
            state: `${prefix}${nonce}`,
            message: `${describe(request.environmentName)} (request ${nonce.slice(0, 8)})`,
          });
          // The request is this call's answer; the client calls again with the person's reply.
          if (answer === "asked") return "declined" as const;
          approvals.delete(nonce);
          return answer === "accepted" || answer === "unavailable" ? answer : ("declined" as const);
        }).pipe(Effect.withSpan("LabServantMcp.approve"));

    const act = (
      caller: Access,
      action: LabServantAction,
      destructive?: { readonly tool: string; readonly describe: (name: string) => string },
    ) =>
      labservant.act(
        action,
        caller._tag === "client"
          ? { _tag: "client", fullAccess: true }
          : {
              _tag: "agent",
              threadId: caller.thread.threadId,
              ...(destructive === undefined
                ? {}
                : {
                    approve: approver(
                      caller.thread,
                      destructive.tool,
                      action,
                      destructive.describe,
                    ),
                  }),
            },
      );

    const actJob = (...input: Parameters<typeof act>) =>
      act(...input).pipe(
        Effect.flatMap(expectResult("job")),
        Effect.map(({ job }) => ({ job })),
      );

    const databasesOf = (env: LabServantEnvironment | undefined) =>
      env === undefined ? "" : ` ${env.database} and ${env.testDatabase}`;

    return {
      status: McpToolAccess.reads(() => access().pipe(Effect.map((caller) => caller.snapshot))),
      environments: McpToolAccess.reads(() =>
        access().pipe(Effect.map(({ snapshot }) => ({ environments: snapshot.environments }))),
      ),
      environment_show: McpToolAccess.reads(({ environment }) =>
        targetOf(environment, { environmentOnly: true }).pipe(
          Effect.flatMap(({ env }) =>
            env === undefined
              ? Effect.fail(new LabServantRefusal({ reason: "not-found" }))
              : Effect.succeed({ environment: env }),
          ),
        ),
      ),
      environment_health: McpToolAccess.reads(({ environment }) =>
        targetOf(environment).pipe(
          Effect.flatMap(({ caller, target }) =>
            act(caller, { _tag: "health.refresh", environmentId: target }),
          ),
          Effect.flatMap(expectResult("health")),
          Effect.map(({ health }) => ({ health })),
        ),
      ),
      clients: McpToolAccess.reads(() =>
        access().pipe(
          Effect.andThen(query({ _tag: "clients" })),
          Effect.map(({ clients, freeBytes }) => ({ clients, freeBytes })),
        ),
      ),
      branches: McpToolAccess.reads(({ search, refresh }) =>
        access().pipe(
          Effect.andThen(
            query({
              _tag: "branches",
              ...(search === undefined ? {} : { search }),
              ...(refresh === undefined ? {} : { refresh }),
            }),
          ),
          Effect.map(({ branches }) => ({ branches })),
        ),
      ),
      jobs: McpToolAccess.reads(({ environment, limit }) =>
        Effect.gen(function* () {
          const caller = yield* access();
          const target =
            environment !== undefined
              ? (yield* resolveTarget(caller, environment)).target
              : caller._tag === "thread"
                ? caller.target
                : undefined;
          const listed = caller.snapshot.jobs.filter(
            (job) => target === undefined || job.target === target,
          );
          return { jobs: listed.slice(-(limit ?? DEFAULT_JOBS)) };
        }),
      ),
      job: McpToolAccess.reads(({ jobId, output }) =>
        jobOf(jobId, output).pipe(Effect.map(({ job }) => ({ job }))),
      ),
      job_wait: McpToolAccess.reads(({ jobId, timeoutSeconds }) =>
        jobOf(jobId).pipe(
          Effect.flatMap(({ job }) =>
            jobs.wait(
              job.id,
              timeoutSeconds === undefined ? DEFAULT_WAIT : Duration.seconds(timeoutSeconds),
            ),
          ),
          Effect.map((job) => ({ job })),
        ),
      ),
      logs: McpToolAccess.reads(({ environment, file, errors, limit }) =>
        Effect.gen(function* () {
          const { target } = yield* targetOf(environment);
          const { files } = yield* query({ _tag: "logs.list", target });
          const chosen =
            file ?? files.find((candidate) => candidate.kind === "laravel")?.path ?? files[0]?.path;
          if (chosen === undefined) return { file: null, files, entries: [] };
          const { entries } = yield* query({
            _tag: "logs.read",
            target,
            file: chosen,
            ...(errors === true ? { errorsOnly: true } : {}),
          });
          // logs.read lists newest first; the tool promises the newest entries, newest last.
          const newest = entries.slice(0, limit ?? DEFAULT_LOG_ENTRIES).reverse();
          return { file: chosen, files, entries: newest };
        }),
      ),
      tasks: McpToolAccess.reads(() =>
        access().pipe(Effect.map(({ snapshot }) => ({ tasks: snapshot.tasks }))),
      ),
      environment_create: McpToolAccess.reads(({ name, client, branch, profile, start }) =>
        sourceWide.pipe(
          Effect.flatMap((caller) =>
            actJob(caller, {
              _tag: "environment.create",
              name,
              client,
              ...(branch === undefined ? {} : { branch }),
              ...(profile === undefined ? {} : { profile }),
              ...(start === undefined ? {} : { start }),
            }),
          ),
        ),
      ),
      source_update: McpToolAccess.reads(() =>
        sourceWide.pipe(Effect.flatMap((caller) => actJob(caller, { _tag: "source.update" }))),
      ),
      test: McpToolAccess.reads(({ environment, filter, path }) =>
        targetOf(environment).pipe(
          Effect.flatMap(({ caller, target }) =>
            actJob(caller, {
              _tag: "test",
              target,
              ...(filter === undefined ? {} : { filter }),
              ...(path === undefined ? {} : { path }),
            }),
          ),
        ),
      ),
      test_commit: McpToolAccess.reads(({ environment, commit, files, filter }) =>
        targetOf(environment, { environmentOnly: true }).pipe(
          Effect.flatMap(({ caller, target }) =>
            actJob(caller, {
              _tag: "testCommit",
              environmentId: target,
              commit,
              ...(files === undefined ? {} : { files }),
              ...(filter === undefined ? {} : { filter }),
            }),
          ),
        ),
      ),
      task_run: McpToolAccess.reads(({ environment, taskId }) =>
        targetOf(environment).pipe(
          Effect.flatMap(({ caller, target }) => actJob(caller, { _tag: "task", target, taskId })),
        ),
      ),
      artisan: McpToolAccess.reads(({ environment, args, confirm }) =>
        targetOf(environment).pipe(
          Effect.flatMap(({ caller, target }) =>
            actJob(
              caller,
              { _tag: "artisan", target, args, ...(confirm === undefined ? {} : { confirm }) },
              {
                tool: "artisan",
                describe: (name) => `Run \`php artisan ${args}\` in ${name}, discarding its data`,
              },
            ),
          ),
        ),
      ),
      composer: McpToolAccess.reads(({ environment, script, confirm }) =>
        targetOf(environment).pipe(
          Effect.flatMap(({ caller, target }) =>
            actJob(
              caller,
              { _tag: "composer", target, script, ...(confirm === undefined ? {} : { confirm }) },
              {
                tool: "composer",
                describe: (name) =>
                  `Run \`composer ${script}\` in ${name}, which rebuilds or wipes a database`,
              },
            ),
          ),
        ),
      ),
      git: McpToolAccess.reads(({ environment, op, branch, ref, create, migrate }) =>
        targetOf(environment, { environmentOnly: true }).pipe(
          Effect.flatMap(({ caller, target }) =>
            actJob(caller, {
              _tag: "git",
              environmentId: target,
              op,
              ...(branch === undefined ? {} : { branch }),
              ...(ref === undefined ? {} : { ref }),
              ...(create === undefined ? {} : { create }),
              ...(migrate === undefined ? {} : { migrate }),
            }),
          ),
        ),
      ),
      environment_maintain: McpToolAccess.reads(({ environment, action }) =>
        targetOf(environment, {
          environmentOnly: action === "resume" || action === "stable-database",
        }).pipe(
          Effect.flatMap(({ caller, target }) =>
            actJob(
              caller,
              action === "resume"
                ? { _tag: "environment.resume", environmentId: target }
                : action === "stable-database"
                  ? { _tag: "environment.stableDatabase", environmentId: target }
                  : { _tag: "environment.routine", target, routine: action },
            ),
          ),
        ),
      ),
      dev_stack: McpToolAccess.reads(({ environment, op }) =>
        targetOf(environment, { environmentOnly: true }).pipe(
          Effect.flatMap(({ caller, target }) =>
            act(caller, { _tag: "dev", environmentId: target, op }),
          ),
        ),
      ),
      login_link: McpToolAccess.reads(({ environment }) =>
        targetOf(environment, { environmentOnly: true }).pipe(
          Effect.flatMap(({ caller, target }) =>
            act(caller, { _tag: "loginLink", environmentId: target }),
          ),
          Effect.flatMap(expectResult("url")),
          Effect.map(({ url }) => ({ url })),
        ),
      ),
      open_on_host: McpToolAccess.reads(({ environment, app }) => {
        const inBrowser = app === "site" || app === "login";
        return targetOf(environment, { environmentOnly: inBrowser }).pipe(
          Effect.flatMap(({ caller, target }) =>
            act(
              caller,
              inBrowser
                ? { _tag: "openInBrowser", environmentId: target, login: app === "login" }
                : { _tag: "openOnHost", target, app },
            ),
          ),
        );
      }),
      job_stop: McpToolAccess.reads(({ jobId }) =>
        jobOf(jobId).pipe(
          Effect.flatMap(({ caller, job }) => actJob(caller, { _tag: "job.stop", jobId: job.id })),
        ),
      ),
      environment_remove: McpToolAccess.reads(({ environment, confirm }) =>
        targetOf(environment, { environmentOnly: true }).pipe(
          Effect.flatMap(({ caller, target, env }) =>
            actJob(
              caller,
              { _tag: "environment.remove", environmentId: target, confirm },
              {
                tool: "environment_remove",
                describe: (name) =>
                  `Remove ${name}: its checkout, its site and its databases${databasesOf(env)}`,
              },
            ),
          ),
        ),
      ),
      test_database_reset: McpToolAccess.reads(({ environment, confirm }) =>
        targetOf(environment, { environmentOnly: true }).pipe(
          Effect.flatMap(({ caller, target, env }) =>
            actJob(
              caller,
              { _tag: "environment.resetTests", environmentId: target, confirm },
              {
                tool: "test_database_reset",
                describe: (name) =>
                  `Rebuild the test database${env === undefined ? "" : ` ${env.testDatabase}`} of ${name} from scratch`,
              },
            ),
          ),
        ),
      ),
      client_switch: McpToolAccess.reads(({ environment, client, profile, confirm }) =>
        targetOf(environment, { environmentOnly: true }).pipe(
          Effect.flatMap(({ caller, target, env }) =>
            actJob(
              caller,
              {
                _tag: "environment.switchClient",
                environmentId: target,
                client,
                ...(profile === undefined ? {} : { profile }),
                confirm,
              },
              {
                tool: "client_switch",
                describe: (name) =>
                  `Replace the application database${env === undefined ? "" : ` ${env.database}`} of ${name} with a copy of ${client}'s`,
              },
            ),
          ),
        ),
      ),
      import: McpToolAccess.reads(({ stateFile, dryRun }) =>
        Effect.gen(function* () {
          const caller = yield* access();
          if (caller._tag !== "client") return yield* noAccess;
          const chosen =
            stateFile === undefined || stateFile === ""
              ? (yield* query({ _tag: "importCandidates" })).defaultPath
              : stateFile;
          if (chosen === null) return yield* new LabServantRefusal({ reason: "not-found" });
          return yield* act(caller, { _tag: "import", stateFile: chosen, dryRun: dryRun ?? false });
        }),
      ),
    };
  }),
);
