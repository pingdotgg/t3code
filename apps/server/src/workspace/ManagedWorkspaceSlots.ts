import { CommandId, GitRefName, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type SandboxInventorySummary } from "@t3tools/contracts/sandboxService";
import { type ServerSandboxInventory } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import { withWorkspaceLease } from "./workspaceLease.ts";
import type { SandboxStatusTarget } from "./SandboxStatusTarget.ts";

const configurationPath = Config.option(Config.String("T3CODE_MANAGED_WORKSPACE_CONFIG"));
const Repository = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/));
const GuestGitRelay = Schema.Struct({
  fetch: Schema.optional(Schema.Boolean),
  push: Schema.optional(Schema.Boolean),
});
export type GuestGitRelay = typeof GuestGitRelay.Type;
const GuestConfiguration = Schema.Struct({
  binary: Schema.String,
  profile: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/)),
  image: Schema.String.check(Schema.isPattern(/^[^@\s]+@sha256:[a-f0-9]{64}$/)),
  providerInstanceId: ProviderInstanceId,
  command: Schema.String,
  gitCommand: Schema.optional(Schema.String),
  args: Schema.optional(Schema.Array(Schema.String)),
  modelRelay: Schema.optional(Schema.Boolean),
  gitRelay: Schema.optional(GuestGitRelay),
  timeoutMs: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1_000, maximum: 86_400_000 })),
  ),
});
type GuestConfiguration = typeof GuestConfiguration.Type;
const GuestLeaseId = Schema.String.check(Schema.isPattern(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/));
const GuestReceipt = Schema.fromJsonString(
  Schema.Struct({
    lease_id: GuestLeaseId,
    provider: Schema.Literal("darwin_vm"),
    deadline: Schema.Struct({
      secs_since_epoch: Schema.Number.check(
        Schema.isInt(),
        Schema.isBetween({ minimum: 1, maximum: Math.floor(Number.MAX_SAFE_INTEGER / 1000) }),
      ),
    }),
  }),
);
const GuestStopReceipt = Schema.fromJsonString(
  Schema.Struct({ lease_id: GuestLeaseId, outcome: Schema.Literal("deleted") }),
);
const guestWorkspaceRoot = "/workspace";
const OperatorConfiguration = Schema.fromJsonString(
  Schema.Struct({
    projects: Schema.Array(
      Schema.Struct({
        projectRoot: Schema.String,
        binary: Schema.String,
        poolConfig: Schema.String,
        repository: Repository,
        guest: Schema.optional(GuestConfiguration),
      }),
    ),
  }),
);
const Pool = Schema.fromJsonString(
  Schema.Struct({
    root: Schema.String,
    slot_count: Schema.Number.check(
      Schema.isInt(),
      Schema.isBetween({ minimum: 1, maximum: 65535 }),
    ),
  }),
);
const ReservationId = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/),
);
const Commit = Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/));
const Reservation = Schema.fromJsonString(
  Schema.Struct({ id: ReservationId, path: Schema.String, commit: Commit, branch: GitRefName }),
);

export class ManagedWorkspaceError extends Schema.TaggedError<ManagedWorkspaceError>()(
  "ManagedWorkspaceError",
  {
    stage: Schema.Literals([
      "configuration",
      "custody",
      "acquire",
      "receipt",
      "release",
      "owner",
      "in-use",
      "guest-create",
      "guest-stop",
      "guest-launch",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.stage) {
      case "configuration":
        return "Could not read the operator's managed workspace slot configuration.";
      case "custody":
        return "Could not record ownership of the managed workspace slot.";
      case "acquire":
        return "Could not acquire a managed workspace slot.";
      case "receipt":
        return "The workspace slot service returned an invalid reservation receipt.";
      case "release":
        return "Could not release the managed workspace slot.";
      case "owner":
        return "A managed workspace can only be removed with its deleted owner thread.";
      case "in-use":
        return "The managed workspace is still referenced by another thread.";
      case "guest-create":
        return "Could not confirm the Darwin lease for this managed workspace.";
      case "guest-stop":
        return "Could not confirm that the Darwin lease has stopped. The workspace remains reserved.";
      case "guest-launch":
        return "The requested thread and working directory do not have a live managed Darwin lease.";
    }
  }
}

interface ManagedProject {
  readonly projectRoot: string;
  readonly binary: string;
  readonly poolConfig: string;
  readonly poolRoot: string;
  readonly slotCount: number;
  readonly repository: string;
  readonly guest?: GuestConfiguration | undefined;
}

interface Claim extends ManagedProject {
  readonly threadId: ThreadId;
  readonly preparationId: CommandId;
  readonly commit: string;
  readonly branch: string;
}

interface Custody extends Claim {
  readonly id: string;
  readonly path: string | null;
  readonly released: number;
  readonly guestConfig: string | null;
  readonly guestState: "planned" | "creating" | "ready" | "stopping" | "stopped" | null;
  readonly guestLeaseId: string | null;
  readonly guestCwd: string | null;
  readonly guestDeadlineMs: number | null;
}

export interface GuestLaunch {
  readonly binary: string;
  readonly profile: string;
  readonly leaseId: string;
  readonly guestCwd: string;
  readonly hostCwd: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly command: string;
  readonly gitCommand?: string | undefined;
  readonly gitRelay?: GuestGitRelay | undefined;
  readonly args: ReadonlyArray<string>;
}

export class ManagedWorkspaceSlots extends Context.Service<
  ManagedWorkspaceSlots,
  {
    readonly inventory: Effect.Effect<ServerSandboxInventory, ManagedWorkspaceError>;
    readonly statusSnapshot: Effect.Effect<
      {
        readonly inventory: SandboxInventorySummary;
        readonly targets: ReadonlyArray<SandboxStatusTarget>;
      },
      ManagedWorkspaceError
    >;
    readonly findProject: (
      projectRoot: string,
    ) => Effect.Effect<ManagedProject | null, ManagedWorkspaceError>;
    readonly acquire: (
      claim: Claim,
    ) => Effect.Effect<
      { readonly path: string; readonly refName: string } | null,
      ManagedWorkspaceError
    >;
    readonly rollback: (input: {
      readonly threadId: ThreadId;
      readonly preparationId: CommandId;
      readonly path: string;
    }) => Effect.Effect<void, ManagedWorkspaceError>;
    readonly removeForDeletedThread: (input: {
      readonly cwd: string;
      readonly path: string;
      readonly threadId?: ThreadId | undefined;
      readonly force?: boolean | undefined;
    }) => Effect.Effect<boolean, ManagedWorkspaceError>;
    readonly isManagedPath: (checkoutPath: string) => Effect.Effect<boolean, ManagedWorkspaceError>;
    readonly ownsActiveCheckout: (
      threadId: ThreadId,
      checkoutPath: string,
    ) => Effect.Effect<boolean, ManagedWorkspaceError>;
    readonly containsRegistered: (
      realPath: string,
    ) => Effect.Effect<boolean, ManagedWorkspaceError>;
    readonly isGuestWorkspacePath: (
      target: string,
      kind?: "entry" | "subtree",
    ) => Effect.Effect<boolean, ManagedWorkspaceError>;
    readonly resolveGuestLaunch: (input: {
      readonly threadId: ThreadId;
      readonly cwd: string;
    }) => Effect.Effect<GuestLaunch | null, ManagedWorkspaceError>;
    readonly resolveGuestOperation: (input: {
      readonly threadId: ThreadId;
      readonly cwd?: string | undefined;
    }) => Effect.Effect<
      (GuestLaunch & { readonly workspaceRoot: string }) | null,
      ManagedWorkspaceError
    >;
  }
>()("t3/workspace/ManagedWorkspaceSlots") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const operatorFile = yield* configurationPath;

  const columnSelection = sql`
    reservation_id AS id, thread_id AS "threadId", preparation_id AS "preparationId",
    project_root AS "projectRoot", binary, pool_config AS "poolConfig", pool_root AS "poolRoot",
    slot_count AS "slotCount", repository, commit_sha AS "commit", branch, path, released,
    guest_config AS "guestConfig", guest_state AS "guestState", guest_lease_id AS "guestLeaseId",
    guest_cwd AS "guestCwd", guest_deadline_ms AS "guestDeadlineMs"
  `;
  const decodeOperatorConfiguration = Schema.decodeUnknownEffect(OperatorConfiguration);
  const decodePool = Schema.decodeUnknownEffect(Pool);
  const decodeReservation = Schema.decodeUnknownEffect(Reservation);
  const guestCodec = Schema.fromJsonString(GuestConfiguration);
  const decodeGuest = Schema.decodeUnknownEffect(guestCodec);
  const encodeGuest = Schema.encodeEffect(guestCodec);
  const decodeGuestReceipt = Schema.decodeUnknownEffect(GuestReceipt);
  const decodeGuestStop = Schema.decodeUnknownEffect(GuestStopReceipt);
  const encodeReservation = Schema.encodeEffect(Reservation);
  const isCommit = Schema.is(Commit);
  const configError = () => new ManagedWorkspaceError({ stage: "configuration" });
  const custodyError = () => new ManagedWorkspaceError({ stage: "custody" });

  const absolute = (value: string) =>
    !value.includes("\0") &&
    path.isAbsolute(value) &&
    path.resolve(value) === value &&
    path.dirname(value) !== value;
  const contains = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };

  const readPoolConfiguration = Effect.fn("ManagedWorkspaceSlots.readPoolConfiguration")(function* (
    poolConfig: string,
  ) {
    if (!absolute(poolConfig)) return yield* configError();
    const pool = yield* fs
      .readFileString(poolConfig)
      .pipe(Effect.flatMap(decodePool), Effect.mapError(configError));
    if (!absolute(pool.root)) return yield* configError();
    const poolRoot = yield* fs.realPath(pool.root).pipe(Effect.mapError(configError));
    if (poolRoot !== pool.root) return yield* configError();
    return { poolRoot, slotCount: pool.slot_count };
  });

  // Recursive host watchers must not predate a changed guest pool boundary.
  const configuredProjects = yield* Effect.cached(
    Effect.gen(function* (): Effect.fn.Return<
      ReadonlyArray<ManagedProject>,
      ManagedWorkspaceError
    > {
      if (Option.isNone(operatorFile) || platform === "win32") return [];
      if (!absolute(operatorFile.value)) return yield* configError();
      const settings = yield* fs
        .readFileString(operatorFile.value)
        .pipe(Effect.flatMap(decodeOperatorConfiguration), Effect.mapError(configError));
      if (
        new Set(settings.projects.map(({ projectRoot }) => projectRoot)).size !==
        settings.projects.length
      ) {
        return yield* configError();
      }
      const projects = yield* Effect.forEach(settings.projects, (project) =>
        Effect.gen(function* () {
          if (
            !absolute(project.projectRoot) ||
            !absolute(project.binary) ||
            (project.guest !== undefined &&
              (!absolute(project.guest.binary) ||
                !absolute(project.guest.command) ||
                (project.guest.gitCommand !== undefined && !absolute(project.guest.gitCommand)) ||
                ((project.guest.gitRelay?.fetch === true ||
                  project.guest.gitRelay?.push === true) &&
                  project.guest.gitCommand === undefined) ||
                project.guest.args?.some((arg) => arg.includes("\0")) === true))
          )
            return yield* configError();
          return { ...project, ...(yield* readPoolConfiguration(project.poolConfig)) };
        }),
      );
      const poolModes = new Map<string, "host" | "guest">();
      for (const project of projects) {
        const mode = project.guest === undefined ? "host" : "guest";
        const prior = poolModes.get(project.poolRoot);
        if (prior !== undefined && prior !== mode) return yield* configError();
        poolModes.set(project.poolRoot, mode);
      }
      const guestRoots = [...poolModes]
        .filter(([, mode]) => mode === "guest")
        .map(([root]) => path.join(root, "slots"));
      if (guestRoots.length === 0) return projects;
      const trustedHostPath = Effect.fn("ManagedWorkspaceSlots.trustedHostPath")(function* (
        target: string,
      ) {
        const resolved = yield* fs.realPath(target).pipe(Effect.mapError(configError));
        if (guestRoots.some((root) => contains(root, target) || contains(root, resolved))) {
          return yield* configError();
        }
        return resolved;
      });
      yield* trustedHostPath(operatorFile.value);
      const resolvedProjects = yield* Effect.forEach(projects, (project) =>
        Effect.gen(function* () {
          const projectRoot = yield* trustedHostPath(project.projectRoot);
          const binary = yield* trustedHostPath(project.binary);
          const poolConfig = yield* trustedHostPath(project.poolConfig);
          const guest =
            project.guest === undefined
              ? undefined
              : {
                  ...project.guest,
                  binary: yield* trustedHostPath(project.guest.binary),
                };
          return { ...project, projectRoot, binary, poolConfig, guest };
        }),
      );
      if (
        new Set(resolvedProjects.map(({ projectRoot }) => projectRoot)).size !==
        resolvedProjects.length
      ) {
        return yield* configError();
      }
      return resolvedProjects;
    }),
  );

  const readInventory = Effect.fn("ManagedWorkspaceSlots.readInventory")(function* () {
    const configuration = yield* configuredProjects.pipe(Effect.result);
    const records = yield* sql<Custody>`
      SELECT ${columnSelection} FROM managed_workspace_slots
      WHERE released = 0 ORDER BY project_root, thread_id
    `.pipe(Effect.mapError(custodyError));
    const now = yield* Clock.currentTimeMillis;
    const projects: ServerSandboxInventory["projects"] =
      configuration._tag === "Failure"
        ? []
        : configuration.success.map((project) => ({
            projectRoot: project.projectRoot,
            repository: project.repository,
            poolRoot: project.poolRoot,
            slotCount: project.slotCount,
            execution: project.guest === undefined ? "host" : "darwin_vm",
            profile: project.guest?.profile ?? null,
            providerInstanceId: project.guest?.providerInstanceId ?? null,
          }));
    return {
      configured: Option.isSome(operatorFile),
      configurationStatus:
        platform === "win32"
          ? "unsupported"
          : configuration._tag === "Failure"
            ? "error"
            : Option.isNone(operatorFile)
              ? "not-configured"
              : "ready",
      projects,
      workspaces: records.map((record) => ({
        threadId: record.threadId,
        projectRoot: record.projectRoot,
        repository: record.repository,
        branch: record.branch,
        path: record.path,
        execution: record.guestConfig === null ? "host" : "darwin_vm",
        guestState: record.guestState,
        leaseId: record.guestLeaseId,
        deadlineMs: record.guestDeadlineMs,
        expired: record.guestDeadlineMs !== null && record.guestDeadlineMs <= now,
      })),
    } satisfies ServerSandboxInventory;
  });

  const readStatusSnapshot = Effect.fn("ManagedWorkspaceSlots.readStatusSnapshot")(function* () {
    const configuration = yield* configuredProjects.pipe(Effect.result);
    const now = yield* Clock.currentTimeMillis;
    const [counts] = yield* sql<{
      total: number;
      host: number;
      vm: number;
      expired: number;
    }>`SELECT count(*) AS total,
      coalesce(sum(CASE WHEN guest_config IS NULL THEN 1 ELSE 0 END), 0) AS host,
      coalesce(sum(CASE WHEN guest_config IS NOT NULL THEN 1 ELSE 0 END), 0) AS vm,
      coalesce(sum(CASE WHEN guest_deadline_ms <= ${now} THEN 1 ELSE 0 END), 0) AS expired
      FROM managed_workspace_slots WHERE released = 0`.pipe(Effect.mapError(custodyError));
    const projects = configuration._tag === "Success" ? configuration.success : [];
    const pools = new Map(projects.map((project) => [project.poolRoot, project.slotCount]));
    const targets =
      platform === "win32"
        ? []
        : projects.flatMap((project) =>
            project.guest === undefined
              ? []
              : [
                  {
                    binary: project.guest.binary,
                    profile: project.guest.profile,
                    provider: "darwin_vm" as const,
                  },
                ],
          );
    return {
      inventory: {
        configured: Option.isSome(operatorFile),
        configurationStatus:
          platform === "win32"
            ? ("unsupported" as const)
            : configuration._tag === "Failure"
              ? ("error" as const)
              : Option.isNone(operatorFile)
                ? ("not-configured" as const)
                : ("ready" as const),
        configuredPoolCount: pools.size,
        configuredSlotCount: [...pools.values()].reduce((total, count) => total + count, 0),
        executionModes: [
          ...new Set(
            projects.map((project) =>
              project.guest === undefined ? ("host" as const) : ("darwin_vm" as const),
            ),
          ),
        ],
        profiles: [...new Set(targets.map((target) => target.profile))].slice(0, 64),
        recordedReservationCount: counts?.total ?? 0,
        recordedHostReservationCount: counts?.host ?? 0,
        recordedVmReservationCount: counts?.vm ?? 0,
        expiredReservationCount: counts?.expired ?? 0,
      } satisfies SandboxInventorySummary,
      targets,
    };
  });

  const findProject = Effect.fn("ManagedWorkspaceSlots.findProject")(function* (
    projectRoot: string,
  ) {
    const projects = yield* configuredProjects;
    if (projects.length === 0) return null;
    const canonical = yield* fs.realPath(projectRoot).pipe(Effect.mapError(configError));
    return projects.find((project) => project.projectRoot === canonical) ?? null;
  });

  const recordForOwner = Effect.fn("ManagedWorkspaceSlots.recordForOwner")(function* (
    threadId: ThreadId,
  ) {
    const [record] = yield* sql<Custody>`
      SELECT ${columnSelection} FROM managed_workspace_slots
      WHERE thread_id = ${threadId}
    `.pipe(Effect.mapError(custodyError));
    return record ?? null;
  });

  const sameAcquisition = (record: Custody, claim: Claim, guestConfig: string | null) =>
    record.preparationId === claim.preparationId &&
    record.projectRoot === claim.projectRoot &&
    record.binary === claim.binary &&
    record.poolConfig === claim.poolConfig &&
    record.poolRoot === claim.poolRoot &&
    record.slotCount === claim.slotCount &&
    record.repository === claim.repository &&
    record.commit === claim.commit &&
    record.branch === claim.branch &&
    record.guestConfig === guestConfig;

  const persistClaim = Effect.fn("ManagedWorkspaceSlots.persistClaim")(function* (claim: Claim) {
    const id = yield* random.uuidV4();
    const guestConfig =
      claim.guest === undefined
        ? null
        : yield* encodeGuest(claim.guest).pipe(Effect.mapError(configError));
    const guestState: Custody["guestState"] = guestConfig === null ? null : "planned";
    const result = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const active = yield* recordForOwner(claim.threadId);
          if (active !== null) {
            // A delete that replays with the same thread and path can only name this generation.
            if (active.released === 1) {
              if (active.guestConfig !== null)
                return yield* new ManagedWorkspaceError({ stage: "guest-create" });
              return null;
            }
            if (!sameAcquisition(active, claim, guestConfig)) return yield* custodyError();
            return active;
          }
          yield* sql`
          INSERT INTO managed_workspace_slots (
            reservation_id, thread_id, preparation_id, project_root, binary, pool_config, pool_root,
            slot_count, repository, commit_sha, branch, guest_config, guest_state
          )
          VALUES (${id}, ${claim.threadId}, ${claim.preparationId}, ${claim.projectRoot},
            ${claim.binary}, ${claim.poolConfig}, ${claim.poolRoot}, ${claim.slotCount},
            ${claim.repository}, ${claim.commit}, ${claim.branch}, ${guestConfig}, ${guestState})
        `;
          return {
            ...claim,
            id,
            path: null,
            released: 0,
            guestConfig,
            guestState,
            guestLeaseId: null,
            guestCwd: null,
            guestDeadlineMs: null,
          } satisfies Custody;
        }),
      )
      .pipe(Effect.mapError(custodyError));
    return result;
  });

  const runCli = Effect.fn("ManagedWorkspaceSlots.runCli")(function* (
    command: ChildProcess.Command,
    stage: "acquire" | "release" | "guest-create" | "guest-stop",
  ) {
    // Process failures and parser diagnostics can contain the reservation capability.
    const { exitCode, output } = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(command);
        const [exitCode, output] = yield* Effect.all(
          [child.exitCode, Stream.mkString(Stream.decodeText(child.stdout))],
          { concurrency: "unbounded" },
        );
        return { exitCode, output };
      }),
    ).pipe(
      Effect.timeout("5 minutes"),
      Effect.mapError((cause) => new ManagedWorkspaceError({ stage, cause })),
    );
    if (exitCode !== 0) return yield* new ManagedWorkspaceError({ stage });
    return output;
  });

  const slotCommand = (record: Custody, args: readonly string[]) =>
    ChildProcess.make(record.binary, ["--config", record.poolConfig, ...args], {
      cwd: path.dirname(record.poolConfig),
      stdin: "ignore",
      stderr: "ignore",
    });
  const guestCommand = (record: Custody, guest: GuestConfiguration, args: readonly string[]) =>
    ChildProcess.make(guest.binary, ["--profile", guest.profile, ...args], {
      cwd: path.dirname(record.poolConfig),
      stdin: "ignore",
      stderr: "ignore",
    });
  const withOwner = <A, E, R>(threadId: ThreadId, work: Effect.Effect<A, E, R>) =>
    withWorkspaceLease(`managed-workspace-owner:${threadId}`, work);

  const runGuestReservation = Effect.fn("ManagedWorkspaceSlots.runGuestReservation")(function* (
    record: Custody,
    checkout: string,
    guest: GuestConfiguration,
    args: (reservationFile: string) => readonly string[],
    stage: "guest-create" | "guest-stop",
  ) {
    const failed = () => new ManagedWorkspaceError({ stage });
    const directory = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-workspace-reservation-" })
      .pipe(Effect.mapError(failed));
    const file = path.join(directory, "reservation.json");
    yield* fs.chmod(directory, 0o700).pipe(Effect.mapError(failed));
    const reservation = yield* encodeReservation({
      id: record.id,
      path: checkout,
      commit: record.commit,
      branch: record.branch,
    }).pipe(Effect.mapError(failed));
    yield* fs
      .writeFileString(file, reservation, { mode: 0o600, flag: "wx" })
      .pipe(Effect.mapError(failed));
    return yield* runCli(guestCommand(record, guest, args(file)), stage);
  }, Effect.scoped);

  const ensureGuest = Effect.fn("ManagedWorkspaceSlots.ensureGuest")(function* (
    record: Custody,
    checkout: string,
  ) {
    if (record.guestConfig === null) return;
    const guestError = () => new ManagedWorkspaceError({ stage: "guest-create" });
    if (record.guestState === "ready") {
      if (
        record.guestLeaseId !== null &&
        record.guestCwd === guestWorkspaceRoot &&
        record.guestDeadlineMs !== null &&
        record.guestDeadlineMs > (yield* Clock.currentTimeMillis)
      )
        return;
      return yield* guestError();
    }
    if (record.guestState !== "planned" && record.guestState !== "creating")
      return yield* guestError();
    const guest = yield* decodeGuest(record.guestConfig).pipe(Effect.mapError(guestError));
    const claimed = yield* sql`
      UPDATE managed_workspace_slots SET guest_state = 'creating'
      WHERE reservation_id = ${record.id} AND path = ${checkout} AND released = 0
        AND guest_state IN ('planned', 'creating') AND guest_lease_id IS NULL
      RETURNING path
    `.pipe(Effect.mapError(custodyError));
    if (claimed.length !== 1) return yield* custodyError();
    const output = yield* runGuestReservation(
      record,
      checkout,
      guest,
      (file) => [
        "create",
        "--image",
        guest.image,
        "--workspace-reservation",
        file,
        "--json",
        ...(guest.timeoutMs === undefined ? [] : ["--timeout", String(guest.timeoutMs)]),
        ...(guest.modelRelay === true ? ["--darwin-model-relay"] : []),
        ...(guest.gitRelay?.fetch === true ? ["--darwin-git-fetch-relay"] : []),
        ...(guest.gitRelay?.push === true ? ["--darwin-git-push-relay"] : []),
      ],
      "guest-create",
    );
    const receipt = yield* decodeGuestReceipt(output).pipe(Effect.mapError(guestError));
    const deadline = receipt.deadline.secs_since_epoch * 1000;
    // Keep the exact grant even if its deadline elapsed while the receipt was in flight.
    const stored = yield* sql`
      UPDATE managed_workspace_slots
      SET guest_state = 'ready', guest_lease_id = ${receipt.lease_id}, guest_cwd = ${guestWorkspaceRoot},
        guest_deadline_ms = ${deadline}
      WHERE reservation_id = ${record.id} AND guest_state = 'creating' AND guest_lease_id IS NULL
      RETURNING path
    `.pipe(Effect.mapError(custodyError));
    if (stored.length !== 1) return yield* custodyError();
    if (deadline <= (yield* Clock.currentTimeMillis)) return yield* guestError();
  });

  const stopGuest = Effect.fn("ManagedWorkspaceSlots.stopGuest")(function* (record: Custody) {
    if (
      record.guestConfig === null ||
      record.guestState === "planned" ||
      record.guestState === "stopped"
    )
      return;
    const stopError = () => new ManagedWorkspaceError({ stage: "guest-stop" });
    const checkout = record.path;
    const leaseId = record.guestLeaseId;
    if (
      (record.guestState !== "creating" &&
        record.guestState !== "ready" &&
        record.guestState !== "stopping") ||
      (record.guestState === "ready" && leaseId === null) ||
      (record.guestState === "creating" && leaseId !== null) ||
      checkout === null
    )
      return yield* stopError();
    const guest = yield* decodeGuest(record.guestConfig).pipe(Effect.mapError(stopError));
    const claimed = yield* sql`
      UPDATE managed_workspace_slots SET guest_state = 'stopping'
      WHERE reservation_id = ${record.id} AND guest_lease_id IS ${leaseId}
        AND guest_state IN ('creating', 'ready', 'stopping') AND released = 0
      RETURNING path
    `.pipe(Effect.mapError(custodyError));
    if (claimed.length !== 1) return yield* custodyError();
    const output = yield* runGuestReservation(
      record,
      checkout,
      guest,
      (file) => [
        "remove",
        ...(leaseId === null ? [] : [leaseId]),
        "--workspace-reservation",
        file,
        "--json",
      ],
      "guest-stop",
    );
    const receipt = yield* decodeGuestStop(output).pipe(Effect.mapError(stopError));
    if (leaseId !== null && receipt.lease_id !== leaseId) return yield* stopError();
    const stopped = yield* sql`
      UPDATE managed_workspace_slots SET guest_state = 'stopped', guest_lease_id = ${receipt.lease_id}
      WHERE reservation_id = ${record.id} AND guest_lease_id IS ${leaseId} AND guest_state = 'stopping' AND released = 0
      RETURNING path
    `.pipe(Effect.mapError(custodyError));
    if (stopped.length !== 1) return yield* custodyError();
  });

  const release = Effect.fn("ManagedWorkspaceSlots.release")(function* (previous: Custody) {
    const record = yield* recordForOwner(previous.threadId);
    if (record === null || record.id !== previous.id) return yield* custodyError();
    if (record.released === 1) return;
    const pool = yield* fs.readFileString(record.poolConfig).pipe(
      Effect.flatMap(decodePool),
      Effect.mapError((cause) => new ManagedWorkspaceError({ stage: "release", cause })),
    );
    if (pool.root !== record.poolRoot)
      return yield* new ManagedWorkspaceError({ stage: "release" });
    yield* stopGuest(record);
    yield* runCli(slotCommand(record, ["release", "--reservation-id", record.id]), "release");
    yield* sql`
      UPDATE managed_workspace_slots SET released = 1 WHERE reservation_id = ${record.id}
    `.pipe(Effect.mapError(custodyError));
  });

  const acquire = Effect.fn("ManagedWorkspaceSlots.acquire")(
    function* (claim: Claim) {
      if (!isCommit(claim.commit)) return yield* new ManagedWorkspaceError({ stage: "receipt" });
      const record = yield* persistClaim(claim);
      if (record === null) return null;
      const pool = yield* readPoolConfiguration(record.poolConfig);
      if (pool.poolRoot !== record.poolRoot || pool.slotCount !== record.slotCount)
        return yield* configError();
      return yield* Effect.gen(function* () {
        const output = yield* runCli(
          slotCommand(record, [
            "acquire",
            "--repository",
            record.repository,
            "--revision",
            record.commit,
            "--branch",
            record.branch,
            "--reservation-id",
            record.id,
          ]),
          "acquire",
        );
        const invalidReceipt = () => new ManagedWorkspaceError({ stage: "receipt" });
        const receipt = yield* decodeReservation(output).pipe(Effect.mapError(invalidReceipt));
        const slot = /^slot-([0-9]{2,5})$/.exec(path.basename(receipt.path));
        const slotNumber = Number(slot?.[1]);
        if (
          receipt.id !== record.id ||
          receipt.commit !== record.commit ||
          receipt.branch !== record.branch ||
          slot === null ||
          slotNumber < 1 ||
          slotNumber > record.slotCount ||
          receipt.path !==
            path.join(record.poolRoot, "slots", `slot-${String(slotNumber).padStart(2, "0")}`) ||
          (record.path !== null && record.path !== receipt.path)
        ) {
          return yield* invalidReceipt();
        }
        if (
          (yield* fs.realPath(receipt.path).pipe(Effect.mapError(invalidReceipt))) !== receipt.path
        ) {
          return yield* invalidReceipt();
        }
        const updated = yield* sql`
        UPDATE managed_workspace_slots SET path = ${receipt.path}
        WHERE reservation_id = ${record.id} AND released = 0
        RETURNING path
      `.pipe(Effect.mapError(custodyError));
        if (updated.length !== 1) return yield* custodyError();
        yield* ensureGuest(record, receipt.path);
        return { path: receipt.path, refName: receipt.branch };
      }).pipe(
        Effect.onError(() =>
          record.path === null
            ? recordForOwner(record.threadId).pipe(
                // An ambiguous create can reconnect through its original key.
                Effect.flatMap((latest) =>
                  latest?.guestState === "creating" ? Effect.void : release(record),
                ),
                Effect.ignore,
              )
            : Effect.void,
        ),
      );
    },
    (effect, claim) => withOwner(claim.threadId, effect),
  );

  const rollback = Effect.fn("ManagedWorkspaceSlots.rollback")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly preparationId: CommandId;
      readonly path: string;
    }) {
      const record = yield* recordForOwner(input.threadId);
      if (
        record === null ||
        record.preparationId !== input.preparationId ||
        record.path !== input.path
      ) {
        return yield* custodyError();
      }
      yield* release(record);
    },
    (effect, input) => withOwner(input.threadId, effect),
  );

  const canonicalPath = (target: string) =>
    fs.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));

  const isGuestWorkspacePath = Effect.fn("ManagedWorkspaceSlots.isGuestWorkspacePath")(function* (
    target: string,
    kind: "entry" | "subtree" = "entry",
  ) {
    const roots = yield* sql<{ readonly root: string }>`
      SELECT path AS root FROM managed_workspace_slots
      WHERE guest_config IS NOT NULL AND released = 0 AND path IS NOT NULL
      UNION SELECT control_root AS root FROM broker_sandbox_conversations
    `.pipe(Effect.mapError(custodyError));
    const projects = yield* configuredProjects;
    const protectedRoots = [
      ...new Set([
        ...roots.map(({ root }) => root),
        ...projects
          .filter((project) => project.guest !== undefined)
          .map(({ poolRoot }) => path.join(poolRoot, "slots")),
      ]),
    ];
    if (protectedRoots.length === 0) return false;
    const inGuest = (candidate: string) => protectedRoots.some((root) => contains(root, candidate));
    const intersects = (candidate: string) =>
      inGuest(candidate) ||
      (kind === "subtree" && protectedRoots.some((root) => contains(candidate, root)));
    if (intersects(path.resolve(target))) return true;

    const visited = new Set<string>();
    const inspect = Effect.fnUntraced(function* (
      input: string,
      whole: boolean,
    ): Effect.fn.Return<boolean, ManagedWorkspaceError> {
      if (visited.has(input)) return false;
      // Avoid following an unbounded chain of aliases.
      if (visited.size >= 64) return yield* custodyError();
      visited.add(input);
      const root = path.parse(input).root;
      const base = root === "" ? path.resolve(".") : root;
      const parts = input
        .slice(root.length)
        .split(path.sep)
        .filter((part) => part.length > 0);
      let prefix = base;
      for (const [index, part] of parts.entries()) {
        // A symlink changes how a later '..' is interpreted. Preserve the named prefix.
        prefix += `${prefix.endsWith(path.sep) ? "" : path.sep}${part}`;
        if (inGuest(path.resolve(prefix))) return true;
        const actual = yield* fs.realPath(prefix).pipe(Effect.option);
        if (
          Option.isSome(actual) &&
          (whole && index === parts.length - 1 ? intersects(actual.value) : inGuest(actual.value))
        ) {
          return true;
        }
        const link = yield* fs.readLink(prefix).pipe(Effect.option);
        if (Option.isSome(link)) {
          const linkTarget = path.isAbsolute(link.value)
            ? link.value
            : `${prefix.slice(0, prefix.lastIndexOf(path.sep))}${path.sep}${link.value}`;
          if (yield* inspect(linkTarget, false)) return true;
        }
      }
      return false;
    });
    return yield* inspect(target, true);
  });

  const resolveGuestLaunch = Effect.fn("ManagedWorkspaceSlots.resolveGuestLaunch")(
    function* (input: { readonly threadId: ThreadId; readonly cwd: string }) {
      const record = yield* recordForOwner(input.threadId);
      const launchError = () => new ManagedWorkspaceError({ stage: "guest-launch" });
      if (record === null || record.guestConfig === null) {
        if (yield* isGuestWorkspacePath(input.cwd)) return yield* launchError();
        return null;
      }
      if (
        record.released !== 0 ||
        record.guestState !== "ready" ||
        record.path === null ||
        record.guestLeaseId === null ||
        record.guestCwd !== guestWorkspaceRoot ||
        record.guestDeadlineMs === null ||
        record.guestDeadlineMs <= (yield* Clock.currentTimeMillis)
      )
        return yield* launchError();
      const root = yield* fs.realPath(record.path).pipe(Effect.mapError(launchError));
      const cwd = yield* fs.realPath(input.cwd).pipe(Effect.mapError(launchError));
      if (root !== record.path || !contains(root, cwd)) return yield* launchError();
      const guest = yield* decodeGuest(record.guestConfig).pipe(Effect.mapError(launchError));
      const relative = path.relative(root, cwd);
      return {
        binary: guest.binary,
        profile: guest.profile,
        leaseId: record.guestLeaseId,
        guestCwd:
          relative === ""
            ? record.guestCwd
            : `${record.guestCwd}/${relative.split(path.sep).join("/")}`,
        hostCwd: path.dirname(record.poolConfig),
        providerInstanceId: guest.providerInstanceId,
        command: guest.command,
        ...(guest.gitCommand === undefined ? {} : { gitCommand: guest.gitCommand }),
        ...(guest.gitRelay === undefined ? {} : { gitRelay: guest.gitRelay }),
        args: guest.args ?? [],
      } satisfies GuestLaunch;
    },
  );

  const resolveGuestOperation = Effect.fn("ManagedWorkspaceSlots.resolveGuestOperation")(
    function* (input: { readonly threadId: ThreadId; readonly cwd?: string | undefined }) {
      const denied = () => new ManagedWorkspaceError({ stage: "guest-launch" });
      const [owner] = yield* sql<{ readonly checkout: string | null }>`
        SELECT json_extract(payload_json, '$.worktreePath') AS checkout
        FROM orchestration_v2_projection_threads
        WHERE thread_id = ${input.threadId} AND deleted_at IS NULL
      `.pipe(Effect.mapError(custodyError));
      if (owner === undefined) return yield* denied();
      const record = yield* recordForOwner(input.threadId);
      if (record === null || record.guestConfig === null) {
        const folders = [owner.checkout, input.cwd];
        for (const folder of folders) {
          if (folder != null && (yield* isGuestWorkspacePath(folder))) return yield* denied();
        }
        return null;
      }
      const workspaceRoot = owner.checkout;
      if (workspaceRoot === null || record.path !== workspaceRoot) return yield* denied();
      const cwd = input.cwd ?? workspaceRoot;
      if (!contains(workspaceRoot, path.resolve(cwd))) return yield* denied();
      const guest = yield* resolveGuestLaunch({ threadId: input.threadId, cwd });
      if (guest === null) return yield* denied();
      return { ...guest, workspaceRoot };
    },
  );

  const isManagedPath = Effect.fn("ManagedWorkspaceSlots.isManagedPath")(function* (
    checkoutPath: string,
  ) {
    const canonical = yield* canonicalPath(checkoutPath);
    const [known] = yield* sql<{ readonly path: string }>`
      SELECT path FROM managed_workspace_slots WHERE path = ${canonical} LIMIT 1
    `.pipe(Effect.mapError(custodyError));
    return known !== undefined;
  });

  const ownsActiveCheckout = Effect.fn("ManagedWorkspaceSlots.ownsActiveCheckout")(function* (
    threadId: ThreadId,
    checkoutPath: string,
  ) {
    const record = yield* recordForOwner(threadId);
    return (
      record !== null &&
      record.released === 0 &&
      record.path === (yield* canonicalPath(checkoutPath))
    );
  });

  const containsRegistered = Effect.fn("ManagedWorkspaceSlots.containsRegistered")(function* (
    realPath: string,
  ) {
    const roots = yield* sql<{ readonly root: string }>`
      SELECT slots.path AS root FROM managed_workspace_slots AS slots
      JOIN orchestration_v2_projection_threads AS owner ON owner.thread_id = slots.thread_id
      WHERE slots.released = 0 AND owner.deleted_at IS NULL
        AND slots.path = json_extract(owner.payload_json, '$.worktreePath')
    `.pipe(Effect.mapError(custodyError));
    for (const { root } of roots) {
      if (
        contains(root, realPath) &&
        (yield* fs.realPath(root).pipe(Effect.orElseSucceed(() => null))) === root
      ) {
        return true;
      }
    }
    return false;
  });

  const removeForDeletedThread = Effect.fn("ManagedWorkspaceSlots.removeForDeletedThread")(
    function* (input: Parameters<ManagedWorkspaceSlots["Service"]["removeForDeletedThread"]>[0]) {
      const target = yield* canonicalPath(path.resolve(input.cwd, input.path));
      if (!(yield* isManagedPath(target))) return false;
      const ownerError = () => new ManagedWorkspaceError({ stage: "owner" });
      if (input.threadId === undefined || input.force !== true) return yield* ownerError();
      const [record] = yield* sql<Custody>`
      SELECT ${columnSelection} FROM managed_workspace_slots
      WHERE thread_id = ${input.threadId} AND path = ${target}
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads AS owner
          WHERE owner.thread_id = ${input.threadId} AND owner.deleted_at IS NOT NULL
          AND json_extract(owner.payload_json, '$.worktreePath') = ${target}
        )
    `.pipe(Effect.mapError(custodyError));
      if (record === undefined || record.projectRoot !== (yield* canonicalPath(input.cwd))) {
        return yield* ownerError();
      }
      if (record.released === 1) return true;
      const bindings = yield* sql<{ readonly checkout: string }>`
      SELECT json_extract(payload_json, '$.worktreePath') AS checkout
      FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL AND json_extract(payload_json, '$.worktreePath') IS NOT NULL
    `.pipe(Effect.mapError(custodyError));
      for (const { checkout } of bindings) {
        if (contains(target, yield* canonicalPath(checkout))) {
          return yield* new ManagedWorkspaceError({ stage: "in-use" });
        }
      }
      yield* release(record);
      return true;
    },
    (effect, input) => (input.threadId === undefined ? effect : withOwner(input.threadId, effect)),
  );

  return ManagedWorkspaceSlots.of({
    inventory: readInventory(),
    statusSnapshot: readStatusSnapshot(),
    findProject,
    acquire,
    rollback,
    removeForDeletedThread,
    isManagedPath,
    ownsActiveCheckout,
    containsRegistered,
    isGuestWorkspacePath,
    resolveGuestLaunch,
    resolveGuestOperation,
  });
});

export const layer = Layer.effect(ManagedWorkspaceSlots, make);
