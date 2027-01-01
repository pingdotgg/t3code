import {
  BUNNY_MAX_CONCURRENT_WORKERS,
  BunnyClaim,
  BunnyClaimId,
  BunnyClaimStatus,
  BunnyDeliverable,
  BunnyDeliverableId,
  BunnyDeliverableKind,
  BunnyError,
  BunnyInboxItem,
  BunnyInboxItemId,
  BunnyInboxSeverity,
  BunnyInboxStatus,
  BunnyModelRouting,
  BunnySnapshot,
  BunnySpace,
  BunnySpaceId,
  BunnyTaskId,
  BunnyTaskRecord,
  BunnyTaskStatus,
  BunnyWorkspaceStrategy,
  type BunnyAcceptanceCheckItem,
  type BunnyArchiveSpaceInput,
  type BunnyDecideClaimInput,
  type BunnyInitializeInput,
  type BunnyUpdateRoutingInput,
  type BunnyUpsertSpaceInput,
  type BunnyUpsertWorkingStateInput,
  type BunnyWorkingStateEntry,
  type BunnyWorkingStateId,
} from "@t3tools/contracts/bunny";
import {
  CommandId,
  MessageId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as BunnyWorkingStateService from "./BunnyWorkingStateService.ts";
import { buildBunnyChiefReminder, buildBunnyWorkerEnvelope } from "./bunnyPrompts.ts";

export type BunnyThreadRole = "chief" | "worker" | "normal";

export interface BunnyCreateTaskInput {
  readonly title: string;
  readonly goal: string;
  readonly acceptanceCriteria?: string | undefined;
  readonly spaceId?: BunnySpaceId | null | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly workspaceStrategy?: BunnyWorkspaceStrategy | undefined;
  readonly baseRef?: string | undefined;
  readonly branch?: string | undefined;
  readonly modelOverride?: ModelSelection | null | undefined;
  readonly allowModelEscalation?: boolean | undefined;
}

export interface BunnySubmitClaimInput {
  readonly taskId: BunnyTaskId;
  readonly title: string;
  readonly verificationSummary: string;
  readonly acceptanceChecklist: ReadonlyArray<BunnyAcceptanceCheckItem>;
  readonly deliverables: ReadonlyArray<{
    readonly title: string;
    readonly kind: BunnyDeliverableKind;
    readonly path?: string | null | undefined;
    readonly summary: string;
  }>;
}

export interface BunnyRecordInboxInput {
  readonly taskId: BunnyTaskId;
  readonly workerThreadId: ThreadId;
  readonly severity: BunnyInboxSeverity;
  readonly runtimeRequestId?: RuntimeRequestId | null | undefined;
  readonly summary: string;
  readonly detail: string;
}

export interface BunnyTaskInspection {
  readonly task: BunnyTaskRecord;
  readonly workerStatus: string;
  readonly latestAssistantExcerpt: string;
  readonly changedFiles: ReadonlyArray<string>;
}

const ConfigRow = Schema.Struct({
  mainThreadId: Schema.NullOr(ThreadId),
  defaultProjectId: Schema.NullOr(ProjectId),
  chiefModelJson: Schema.NullOr(Schema.String),
  workerModelJson: Schema.NullOr(Schema.String),
  enforceAsymmetricRouting: Schema.Number,
  maxConcurrentWorkers: Schema.Number,
  lastUserVerbatim: Schema.String,
});

const SpaceRow = Schema.Struct({
  id: BunnySpaceId,
  name: Schema.String,
  goal: Schema.NullOr(Schema.String),
  projectIdsJson: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  archivedAt: Schema.NullOr(Schema.String),
});

const TaskRow = Schema.Struct({
  id: BunnyTaskId,
  spaceId: Schema.NullOr(BunnySpaceId),
  workerThreadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  goal: Schema.String,
  acceptanceCriteria: Schema.String,
  userVerbatim: Schema.String,
  injectedConstraints: Schema.String,
  workspaceStrategy: BunnyWorkspaceStrategy,
  worktreePath: Schema.NullOr(Schema.String),
  branchName: Schema.NullOr(Schema.String),
  modelSelectionJson: Schema.NullOr(Schema.String),
  status: BunnyTaskStatus,
  latestSummary: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

const InboxRow = Schema.Struct({
  id: BunnyInboxItemId,
  taskId: BunnyTaskId,
  workerThreadId: ThreadId,
  severity: BunnyInboxSeverity,
  runtimeRequestId: Schema.NullOr(RuntimeRequestId),
  summary: Schema.String,
  detail: Schema.String,
  status: BunnyInboxStatus,
  createdAt: Schema.String,
  resolvedAt: Schema.NullOr(Schema.String),
});

const DeliverableRow = Schema.Struct({
  id: BunnyDeliverableId,
  claimId: Schema.NullOr(BunnyClaimId),
  taskId: BunnyTaskId,
  spaceId: Schema.NullOr(BunnySpaceId),
  projectId: ProjectId,
  workerThreadId: ThreadId,
  title: Schema.String,
  kind: BunnyDeliverableKind,
  path: Schema.NullOr(Schema.String),
  summary: Schema.String,
  createdAt: Schema.String,
});

const ClaimRow = Schema.Struct({
  id: BunnyClaimId,
  taskId: BunnyTaskId,
  spaceId: Schema.NullOr(BunnySpaceId),
  workerThreadId: ThreadId,
  title: Schema.String,
  goal: Schema.String,
  verificationSummary: Schema.String,
  acceptanceChecklistJson: Schema.String,
  status: BunnyClaimStatus,
  feedback: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  decidedAt: Schema.NullOr(Schema.String),
});

const decodeModelSelection = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));
const encodeModelSelection = Schema.encodeSync(Schema.fromJsonString(ModelSelection));
const decodeProjectIds = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(ProjectId)));
const encodeProjectIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(ProjectId)));
const decodeConfigRowTuple = Schema.decodeUnknownEffect(Schema.Tuple([ConfigRow]));
const decodeSpaceRows = Schema.decodeUnknownEffect(Schema.Array(SpaceRow));
const decodeSpaceRowTuple = Schema.decodeUnknownEffect(Schema.Tuple([SpaceRow]));
const decodeTaskRows = Schema.decodeUnknownEffect(Schema.Array(TaskRow));
const decodeTaskRowTuple = Schema.decodeUnknownEffect(Schema.Tuple([TaskRow]));
const decodeInboxRows = Schema.decodeUnknownEffect(Schema.Array(InboxRow));
const decodeInboxRowTuple = Schema.decodeUnknownEffect(Schema.Tuple([InboxRow]));
const decodeDeliverableRows = Schema.decodeUnknownEffect(Schema.Array(DeliverableRow));
const decodeClaimRows = Schema.decodeUnknownEffect(Schema.Array(ClaimRow));
const decodeClaimRowTuple = Schema.decodeUnknownEffect(Schema.Tuple([ClaimRow]));
const decodeChecklist = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        item: Schema.String,
        passed: Schema.Boolean,
        note: Schema.optional(Schema.String),
      }),
    ),
  ),
);
const encodeChecklist = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        item: Schema.String,
        passed: Schema.Boolean,
        note: Schema.optional(Schema.String),
      }),
    ),
  ),
);

const fail = (code: BunnyError["code"], message: string, cause?: unknown) =>
  new BunnyError({ code, message, ...(cause === undefined ? {} : { cause }) });

const parseModel = (raw: string | null): ModelSelection | null =>
  raw === null ? null : Option.getOrNull(decodeModelSelection(raw));

const toSpace = (row: typeof SpaceRow.Type): BunnySpace => ({
  id: row.id,
  name: row.name,
  goal: row.goal,
  projectIds: Option.getOrElse(decodeProjectIds(row.projectIdsJson), () => []),
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  archivedAt: row.archivedAt,
});

const toTask = (row: typeof TaskRow.Type): BunnyTaskRecord => ({
  id: row.id,
  spaceId: row.spaceId,
  workerThreadId: row.workerThreadId,
  projectId: row.projectId,
  title: row.title,
  goal: row.goal,
  acceptanceCriteria: row.acceptanceCriteria,
  userVerbatim: row.userVerbatim,
  injectedConstraints: row.injectedConstraints,
  workspaceStrategy: row.workspaceStrategy,
  worktreePath: row.worktreePath,
  branchName: row.branchName,
  modelSelection: parseModel(row.modelSelectionJson),
  status: row.status,
  latestSummary: row.latestSummary,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const toInboxItem = (row: typeof InboxRow.Type): BunnyInboxItem => ({
  id: row.id,
  taskId: row.taskId,
  workerThreadId: row.workerThreadId,
  severity: row.severity,
  runtimeRequestId: row.runtimeRequestId,
  summary: row.summary,
  detail: row.detail,
  status: row.status,
  createdAt: row.createdAt,
  resolvedAt: row.resolvedAt,
});

const toDeliverable = (row: typeof DeliverableRow.Type): BunnyDeliverable => ({
  id: row.id,
  claimId: row.claimId,
  taskId: row.taskId,
  spaceId: row.spaceId,
  projectId: row.projectId,
  workerThreadId: row.workerThreadId,
  title: row.title,
  kind: row.kind,
  path: row.path,
  summary: row.summary,
  createdAt: row.createdAt,
});

interface RoleIndex {
  readonly mainThreadId: ThreadId | null;
  readonly workerThreadIds: ReadonlySet<ThreadId>;
}

const ACTIVE_EXECUTION_STATUSES: ReadonlySet<BunnyTaskStatus> = new Set([
  "running",
  "blocked_gate",
  "rework_requested",
]);

export class BunnyService extends Context.Service<
  BunnyService,
  {
    readonly getSnapshot: () => Effect.Effect<BunnySnapshot, BunnyError>;
    readonly subscribeSnapshot: () => Stream.Stream<BunnySnapshot, BunnyError>;
    readonly roleOfThread: (threadId: ThreadId) => Effect.Effect<BunnyThreadRole>;
    readonly getMainThreadId: () => Effect.Effect<ThreadId | null>;
    readonly initialize: (input: BunnyInitializeInput) => Effect.Effect<BunnySnapshot, BunnyError>;
    readonly updateRouting: (
      input: BunnyUpdateRoutingInput,
    ) => Effect.Effect<BunnySnapshot, BunnyError>;
    readonly upsertSpace: (input: BunnyUpsertSpaceInput) => Effect.Effect<BunnySpace, BunnyError>;
    readonly archiveSpace: (input: BunnyArchiveSpaceInput) => Effect.Effect<BunnySpace, BunnyError>;
    readonly upsertWorkingState: (
      input: BunnyUpsertWorkingStateInput,
    ) => Effect.Effect<BunnyWorkingStateEntry, BunnyError>;
    readonly resolveWorkingState: (
      id: BunnyWorkingStateId,
    ) => Effect.Effect<BunnyWorkingStateEntry, BunnyError>;
    readonly recordUserVerbatim: (threadId: ThreadId, text: string) => Effect.Effect<void, never>;
    readonly buildChiefTurnReminder: (
      threadId: ThreadId,
    ) => Effect.Effect<string | undefined, never>;
    readonly createTask: (
      input: BunnyCreateTaskInput,
    ) => Effect.Effect<BunnyTaskRecord, BunnyError>;
    readonly sendTask: (input: {
      readonly taskId: BunnyTaskId;
      readonly instruction: string;
    }) => Effect.Effect<BunnyTaskRecord, BunnyError>;
    readonly stopTask: (input: {
      readonly taskId: BunnyTaskId;
      readonly reason?: string | undefined;
    }) => Effect.Effect<BunnyTaskRecord, BunnyError>;
    readonly inspectTask: (taskId: BunnyTaskId) => Effect.Effect<BunnyTaskInspection, BunnyError>;
    readonly submitClaim: (input: BunnySubmitClaimInput) => Effect.Effect<BunnyClaim, BunnyError>;
    readonly decideClaim: (input: BunnyDecideClaimInput) => Effect.Effect<BunnyClaim, BunnyError>;
    readonly findTaskByWorkerThread: (
      workerThreadId: ThreadId,
    ) => Effect.Effect<BunnyTaskRecord | null, BunnyError>;
    readonly updateTaskStatus: (input: {
      readonly taskId: BunnyTaskId;
      readonly status: BunnyTaskStatus;
      readonly latestSummary?: string | null | undefined;
    }) => Effect.Effect<BunnyTaskRecord, BunnyError>;
    readonly recordInboxItem: (
      input: BunnyRecordInboxInput,
    ) => Effect.Effect<BunnyInboxItem, BunnyError>;
    readonly resolveInboxItem: (id: BunnyInboxItemId) => Effect.Effect<BunnySnapshot, BunnyError>;
    readonly resolveInboxByRuntimeRequest: (
      runtimeRequestId: RuntimeRequestId,
    ) => Effect.Effect<void, BunnyError>;
    readonly drainQueuedTasks: () => Effect.Effect<number, BunnyError>;
    readonly notifyChanged: () => Effect.Effect<void>;
  }
>()("t3/bunny/BunnyService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const workingState = yield* BunnyWorkingStateService.BunnyWorkingStateService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathService = yield* Effect.serviceOption(Path.Path);

  const changes = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);

  const roleCache = yield* Ref.make<RoleIndex | null>(null);

  const refreshRoleCache = Effect.fnUntraced(function* () {
    const configRows = yield* sql<{ mainThreadId: string | null }>`
      SELECT main_thread_id AS "mainThreadId" FROM bunny_config WHERE id = 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed(() => []),
    );
    const workerRows = yield* sql<{ workerThreadId: string }>`
      SELECT worker_thread_id AS "workerThreadId" FROM bunny_tasks
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed(() => []),
    );
    const index: RoleIndex = {
      mainThreadId: (configRows[0]?.mainThreadId ?? null) as ThreadId | null,
      workerThreadIds: new Set(workerRows.map((row) => row.workerThreadId as ThreadId)),
    };
    yield* Ref.set(roleCache, index);
    return index;
  });

  const getRoleIndex = Effect.fnUntraced(function* () {
    const cached = yield* Ref.get(roleCache);
    if (cached !== null) return cached;
    return yield* refreshRoleCache();
  });

  const roleOfThread: BunnyService["Service"]["roleOfThread"] = Effect.fnUntraced(
    function* (threadId) {
      const index = yield* getRoleIndex();
      if (index.mainThreadId === threadId) return "chief";
      if (index.workerThreadIds.has(threadId)) return "worker";
      return "normal";
    },
  );

  const getMainThreadId: BunnyService["Service"]["getMainThreadId"] = Effect.fnUntraced(
    function* () {
      const index = yield* getRoleIndex();
      return index.mainThreadId;
    },
  );

  const loadConfig = Effect.fnUntraced(function* () {
    const rows = yield* sql`
      SELECT
        main_thread_id AS "mainThreadId",
        default_project_id AS "defaultProjectId",
        chief_model_json AS "chiefModelJson",
        worker_model_json AS "workerModelJson",
        enforce_asymmetric_routing AS "enforceAsymmetricRouting",
        max_concurrent_workers AS "maxConcurrentWorkers",
        last_user_verbatim AS "lastUserVerbatim"
      FROM bunny_config
      WHERE id = 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => fail("internal_error", "Could not read Bunny config.", cause)),
    );
    if (rows.length === 0) return null;
    const [row] = yield* decodeConfigRowTuple(rows).pipe(
      Effect.mapError((cause) => fail("internal_error", "Stored Bunny config is invalid.", cause)),
    );
    return row;
  });

  const listSpaces = Effect.fnUntraced(function* () {
    const rows = yield* sql`
      SELECT
        space_id AS "id",
        name,
        goal,
        project_ids_json AS "projectIdsJson",
        created_at AS "createdAt",
        updated_at AS "updatedAt",
        archived_at AS "archivedAt"
      FROM bunny_spaces
      ORDER BY updated_at DESC, created_at DESC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => fail("internal_error", "Could not read Bunny spaces.", cause)),
    );
    const decoded = yield* decodeSpaceRows(rows).pipe(
      Effect.mapError((cause) => fail("internal_error", "Stored Bunny spaces are invalid.", cause)),
    );
    return decoded.map(toSpace);
  });

  const listTasks = Effect.fnUntraced(function* () {
    const rows = yield* sql`
      SELECT
        task_id AS "id",
        space_id AS "spaceId",
        worker_thread_id AS "workerThreadId",
        project_id AS "projectId",
        title,
        goal,
        acceptance_criteria AS "acceptanceCriteria",
        user_verbatim AS "userVerbatim",
        injected_constraints AS "injectedConstraints",
        workspace_strategy AS "workspaceStrategy",
        worktree_path AS "worktreePath",
        branch_name AS "branchName",
        model_selection_json AS "modelSelectionJson",
        status,
        latest_summary AS "latestSummary",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM bunny_tasks
      ORDER BY updated_at DESC, created_at DESC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => fail("internal_error", "Could not read Bunny tasks.", cause)),
    );
    const decoded = yield* decodeTaskRows(rows).pipe(
      Effect.mapError((cause) => fail("internal_error", "Stored Bunny tasks are invalid.", cause)),
    );
    return decoded.map(toTask);
  });

  const listInbox = Effect.fnUntraced(function* () {
    const rows = yield* sql`
      SELECT
        item_id AS "id",
        task_id AS "taskId",
        worker_thread_id AS "workerThreadId",
        severity,
        runtime_request_id AS "runtimeRequestId",
        summary,
        detail,
        status,
        created_at AS "createdAt",
        resolved_at AS "resolvedAt"
      FROM bunny_inbox
      ORDER BY created_at DESC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => fail("internal_error", "Could not read Bunny inbox.", cause)),
    );
    const decoded = yield* decodeInboxRows(rows).pipe(
      Effect.mapError((cause) => fail("internal_error", "Stored Bunny inbox is invalid.", cause)),
    );
    return decoded.map(toInboxItem);
  });

  const listDeliverables = Effect.fnUntraced(function* () {
    const rows = yield* sql`
      SELECT
        deliverable_id AS "id",
        claim_id AS "claimId",
        task_id AS "taskId",
        space_id AS "spaceId",
        project_id AS "projectId",
        worker_thread_id AS "workerThreadId",
        title,
        kind,
        path,
        summary,
        created_at AS "createdAt"
      FROM bunny_deliverables
      ORDER BY created_at DESC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) =>
        fail("internal_error", "Could not read Bunny deliverables.", cause),
      ),
    );
    const decoded = yield* decodeDeliverableRows(rows).pipe(
      Effect.mapError((cause) =>
        fail("internal_error", "Stored Bunny deliverables are invalid.", cause),
      ),
    );
    return decoded.map(toDeliverable);
  });

  const listClaims = Effect.fnUntraced(function* (deliverables: ReadonlyArray<BunnyDeliverable>) {
    const rows = yield* sql`
      SELECT
        claim_id AS "id",
        task_id AS "taskId",
        space_id AS "spaceId",
        worker_thread_id AS "workerThreadId",
        title,
        goal,
        verification_summary AS "verificationSummary",
        acceptance_checklist_json AS "acceptanceChecklistJson",
        status,
        feedback,
        created_at AS "createdAt",
        decided_at AS "decidedAt"
      FROM bunny_claims
      ORDER BY created_at DESC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => fail("internal_error", "Could not read Bunny claims.", cause)),
    );
    const decoded = yield* decodeClaimRows(rows).pipe(
      Effect.mapError((cause) => fail("internal_error", "Stored Bunny claims are invalid.", cause)),
    );
    const byClaim = new Map<BunnyClaimId, BunnyDeliverable[]>();
    for (const deliverable of deliverables) {
      if (deliverable.claimId === null) continue;
      const group = byClaim.get(deliverable.claimId) ?? [];
      group.push(deliverable);
      byClaim.set(deliverable.claimId, group);
    }
    return decoded.map((row): BunnyClaim => ({
      id: row.id,
      taskId: row.taskId,
      spaceId: row.spaceId,
      workerThreadId: row.workerThreadId,
      title: row.title,
      goal: row.goal,
      verificationSummary: row.verificationSummary,
      acceptanceChecklist: Option.getOrElse(decodeChecklist(row.acceptanceChecklistJson), () => []),
      deliverables: byClaim.get(row.id) ?? [],
      status: row.status,
      feedback: row.feedback,
      createdAt: row.createdAt,
      decidedAt: row.decidedAt,
    }));
  });

  const getSnapshot: BunnyService["Service"]["getSnapshot"] = Effect.fn("BunnyService.getSnapshot")(
    function* () {
      const config = yield* loadConfig();
      const [spaces, wsEntries, tasks, inbox, deliverables, rendered] = yield* Effect.all([
        listSpaces(),
        workingState.list(),
        listTasks(),
        listInbox(),
        listDeliverables(),
        workingState.renderForInjection({ spaceId: null }),
      ]);
      const claims = yield* listClaims(deliverables);
      const routing: BunnyModelRouting = {
        chiefModel: config ? parseModel(config.chiefModelJson) : null,
        workerModel: config ? parseModel(config.workerModelJson) : null,
        enforceAsymmetricRouting: config ? config.enforceAsymmetricRouting !== 0 : true,
        maxConcurrentWorkers: config
          ? Math.max(1, Math.min(BUNNY_MAX_CONCURRENT_WORKERS, config.maxConcurrentWorkers))
          : BUNNY_MAX_CONCURRENT_WORKERS,
      };
      return {
        initialized: config !== null && config.mainThreadId !== null,
        mainThreadId: config?.mainThreadId ?? null,
        defaultProjectId: config?.defaultProjectId ?? null,
        routing,
        renderedConstraints: rendered.text,
        renderedConstraintsTokenEstimate: rendered.tokenEstimate,
        spaces,
        workingState: wsEntries,
        tasks,
        inbox,
        claims,
        deliverables,
      };
    },
  );

  const subscribeSnapshot: BunnyService["Service"]["subscribeSnapshot"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(getSnapshot()),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => getSnapshot())),
        );
      }),
    );

  const resolveProjectDefaultModel = Effect.fnUntraced(function* (projectId: ProjectId) {
    const project = yield* projects.get(projectId).pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.match(project, {
      onNone: () => null,
      onSome: (row) => row.defaultModelSelection,
    });
  });

  const resolveDefaultWorkspaceStrategy = Effect.fnUntraced(function* (projectId: ProjectId) {
    if (Option.isNone(fileSystem) || Option.isNone(pathService)) return "shared" as const;
    const project = yield* projects.get(projectId).pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(project)) return "shared" as const;
    const gitMarker = pathService.value.join(project.value.workspaceRoot, ".git");
    const hasGit = yield* fileSystem.value
      .exists(gitMarker)
      .pipe(Effect.orElseSucceed(() => false));
    return hasGit ? ("worktree" as const) : ("shared" as const);
  });

  const initialize: BunnyService["Service"]["initialize"] = Effect.fn("BunnyService.initialize")(
    function* (input) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const existing = yield* loadConfig();
      const chiefModel =
        input.chiefModel !== undefined
          ? input.chiefModel
          : ((existing ? parseModel(existing.chiefModelJson) : null) ??
            (yield* resolveProjectDefaultModel(input.projectId)));
      const workerModel =
        input.workerModel !== undefined
          ? input.workerModel
          : existing
            ? parseModel(existing.workerModelJson)
            : chiefModel;
      const enforceAsymmetric =
        input.enforceAsymmetricRouting ??
        (existing ? existing.enforceAsymmetricRouting !== 0 : true);
      const maxConcurrent = Math.max(
        1,
        Math.min(
          BUNNY_MAX_CONCURRENT_WORKERS,
          input.maxConcurrentWorkers ??
            existing?.maxConcurrentWorkers ??
            BUNNY_MAX_CONCURRENT_WORKERS,
        ),
      );

      let mainThreadId = input.adoptThreadId ?? existing?.mainThreadId ?? null;
      if (mainThreadId === null) {
        if (chiefModel === null) {
          return yield* fail(
            "invalid_request",
            "Select a Chief model (chiefModel) to initialize Bunny Chief.",
          );
        }
        const launched = yield* threadLaunch
          .launch({
            commandId: CommandId.make(`bunny:init:${yield* random.uuidV4()}`),
            projectId: input.projectId,
            title: "Bunny Chief",
            titleRenamed: true,
            generateTitle: false,
            modelSelection: chiefModel,
            runtimeMode: "approval-required",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(
            Effect.mapError((cause) =>
              fail("internal_error", "Could not create Bunny Chief main thread.", cause),
            ),
          );
        mainThreadId = launched.threadId;
      }

      const chiefJson = chiefModel === null ? null : encodeModelSelection(chiefModel);
      const workerJson = workerModel === null ? null : encodeModelSelection(workerModel);

      yield* sql`
        INSERT INTO bunny_config (
          id, main_thread_id, default_project_id, chief_model_json, worker_model_json,
          enforce_asymmetric_routing, max_concurrent_workers, last_user_verbatim, created_at, updated_at
        )
        VALUES (
          1, ${mainThreadId}, ${input.projectId}, ${chiefJson}, ${workerJson},
          ${enforceAsymmetric ? 1 : 0}, ${maxConcurrent}, ${existing?.lastUserVerbatim ?? ""}, ${now}, ${now}
        )
        ON CONFLICT(id) DO UPDATE SET
          main_thread_id = excluded.main_thread_id,
          default_project_id = excluded.default_project_id,
          chief_model_json = excluded.chief_model_json,
          worker_model_json = excluded.worker_model_json,
          enforce_asymmetric_routing = excluded.enforce_asymmetric_routing,
          max_concurrent_workers = excluded.max_concurrent_workers,
          updated_at = excluded.updated_at
      `.pipe(
        Effect.mapError((cause) => fail("internal_error", "Could not save Bunny config.", cause)),
      );

      yield* refreshRoleCache();
      yield* notifyChanged;
      return yield* getSnapshot();
    },
  );

  const updateRouting: BunnyService["Service"]["updateRouting"] = Effect.fn(
    "BunnyService.updateRouting",
  )(function* (input) {
    const existing = yield* loadConfig();
    if (existing === null) {
      return yield* fail("not_initialized", "Bunny Chief is not initialized yet.");
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    const chiefModel =
      input.chiefModel !== undefined ? input.chiefModel : parseModel(existing.chiefModelJson);
    const workerModel =
      input.workerModel !== undefined ? input.workerModel : parseModel(existing.workerModelJson);
    const enforceAsymmetric =
      input.enforceAsymmetricRouting ?? existing.enforceAsymmetricRouting !== 0;
    const maxConcurrent = Math.max(
      1,
      Math.min(
        BUNNY_MAX_CONCURRENT_WORKERS,
        input.maxConcurrentWorkers ?? existing.maxConcurrentWorkers,
      ),
    );
    yield* sql`
      UPDATE bunny_config
      SET chief_model_json = ${chiefModel === null ? null : encodeModelSelection(chiefModel)},
          worker_model_json = ${workerModel === null ? null : encodeModelSelection(workerModel)},
          enforce_asymmetric_routing = ${enforceAsymmetric ? 1 : 0},
          max_concurrent_workers = ${maxConcurrent},
          updated_at = ${now}
      WHERE id = 1
    `.pipe(
      Effect.mapError((cause) => fail("internal_error", "Could not update Bunny routing.", cause)),
    );
    yield* notifyChanged;
    return yield* getSnapshot();
  });

  const upsertSpace: BunnyService["Service"]["upsertSpace"] = Effect.fn("BunnyService.upsertSpace")(
    function* (input) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const id = input.id ?? BunnySpaceId.make(`bspace:${yield* random.uuidV4()}`);
      const projectIdsJson = encodeProjectIds(input.projectIds ?? []);
      const rows = yield* sql`
        INSERT INTO bunny_spaces (space_id, name, goal, project_ids_json, created_at, updated_at, archived_at)
        VALUES (${id}, ${input.name}, ${input.goal ?? null}, ${projectIdsJson}, ${now}, ${now}, NULL)
        ON CONFLICT(space_id) DO UPDATE SET
          name = excluded.name,
          goal = COALESCE(${input.goal === undefined ? null : input.goal}, goal),
          project_ids_json = CASE
            WHEN ${input.projectIds === undefined ? 1 : 0} = 1 THEN project_ids_json
            ELSE excluded.project_ids_json
          END,
          updated_at = excluded.updated_at
        RETURNING
          space_id AS "id",
          name,
          goal,
          project_ids_json AS "projectIdsJson",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt"
      `.pipe(
        Effect.mapError((cause) => fail("internal_error", "Could not save Bunny space.", cause)),
      );
      const [saved] = yield* decodeSpaceRowTuple(rows).pipe(
        Effect.mapError((cause) => fail("internal_error", "Saved space is invalid.", cause)),
      );
      yield* notifyChanged;
      return toSpace(saved);
    },
  );

  const archiveSpace: BunnyService["Service"]["archiveSpace"] = Effect.fn(
    "BunnyService.archiveSpace",
  )(function* (input) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const archivedAt = input.archived === false ? null : now;
    const rows = yield* sql`
      UPDATE bunny_spaces
      SET archived_at = ${archivedAt}, updated_at = ${now}
      WHERE space_id = ${input.id}
      RETURNING
        space_id AS "id",
        name,
        goal,
        project_ids_json AS "projectIdsJson",
        created_at AS "createdAt",
        updated_at AS "updatedAt",
        archived_at AS "archivedAt"
    `.pipe(
      Effect.mapError((cause) => fail("internal_error", "Could not archive Bunny space.", cause)),
    );
    if (rows.length === 0) {
      return yield* fail("not_found", `Bunny space ${input.id} was not found.`);
    }
    const [saved] = yield* decodeSpaceRowTuple(rows).pipe(
      Effect.mapError((cause) => fail("internal_error", "Archived space is invalid.", cause)),
    );
    yield* notifyChanged;
    return toSpace(saved);
  });

  const upsertWorkingState: BunnyService["Service"]["upsertWorkingState"] = Effect.fn(
    "BunnyService.upsertWorkingState",
  )(function* (input) {
    const entry = yield* workingState.upsert(input);
    yield* notifyChanged;
    return entry;
  });

  const resolveWorkingState: BunnyService["Service"]["resolveWorkingState"] = Effect.fn(
    "BunnyService.resolveWorkingState",
  )(function* (id) {
    const entry = yield* workingState.resolve(id);
    yield* notifyChanged;
    return entry;
  });

  const recordUserVerbatim: BunnyService["Service"]["recordUserVerbatim"] = Effect.fnUntraced(
    function* (threadId, text) {
      const mainThreadId = yield* getMainThreadId();
      if (mainThreadId !== threadId) return;
      const trimmed = text.trim();
      if (trimmed.length === 0) return;
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        UPDATE bunny_config
        SET last_user_verbatim = ${trimmed}, updated_at = ${now}
        WHERE id = 1
      `.pipe(Effect.ignore);
    },
  );

  const buildChiefTurnReminder: BunnyService["Service"]["buildChiefTurnReminder"] =
    Effect.fnUntraced(function* (threadId) {
      const mainThreadId = yield* getMainThreadId();
      if (mainThreadId !== threadId) return undefined;
      const loaded = yield* Effect.all([
        workingState.renderForInjection({ spaceId: null }),
        listTasks(),
        listInbox(),
      ]).pipe(Effect.orElseSucceed(() => null));
      if (loaded === null) return undefined;
      const [rendered, tasks, inbox] = loaded;
      return buildBunnyChiefReminder({
        renderedConstraints: rendered.text,
        tasks,
        batchedQuestions: inbox.filter((item) => item.severity === "batched_question"),
      });
    });

  const dispatchWorkerPrompt = Effect.fnUntraced(function* (task: BunnyTaskRecord, text: string) {
    yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`bunny:task-msg:${task.id}:${yield* random.uuidV4()}`),
        threadId: task.workerThreadId,
        messageId: MessageId.make(`msg:bunny-task:${yield* random.uuidV4()}`),
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.mapError((cause) =>
          fail(
            "internal_error",
            `Could not dispatch prompt to worker ${task.workerThreadId}.`,
            cause,
          ),
        ),
      );
  });

  const createTask: BunnyService["Service"]["createTask"] = Effect.fn("BunnyService.createTask")(
    function* (input) {
      const config = yield* loadConfig();
      if (config === null || config.mainThreadId === null) {
        return yield* fail("not_initialized", "Bunny Chief is not initialized yet.");
      }
      const projectId = input.projectId ?? config.defaultProjectId;
      if (projectId === null) {
        return yield* fail(
          "invalid_request",
          "No projectId specified and no default project configured.",
        );
      }

      const chiefModel = parseModel(config.chiefModelJson);
      const defaultWorkerModel = parseModel(config.workerModelJson) ?? chiefModel;
      let selectedModel = input.modelOverride ?? defaultWorkerModel;

      // Asymmetric routing guardrail: prevent silent escalation to flagship coordinator model.
      if (
        config.enforceAsymmetricRouting !== 0 &&
        input.modelOverride != null &&
        chiefModel !== null &&
        defaultWorkerModel !== null &&
        !modelSelectionsEqual(chiefModel, defaultWorkerModel) &&
        modelSelectionsEqual(input.modelOverride, chiefModel) &&
        input.allowModelEscalation !== true
      ) {
        return yield* fail(
          "capability_denied",
          `Asymmetric routing blocked escalation to flagship model ${chiefModel.model}. Use the configured worker model (${defaultWorkerModel.model}) or pass allowModelEscalation: true.`,
        );
      }
      if (selectedModel === null) {
        selectedModel = yield* resolveProjectDefaultModel(projectId);
      }
      if (selectedModel === null) {
        return yield* fail(
          "invalid_request",
          "No worker model configured for Bunny routing and project has no default model.",
        );
      }

      const existingTasks = yield* listTasks();
      const activeCount = existingTasks.filter((t) =>
        ACTIVE_EXECUTION_STATUSES.has(t.status),
      ).length;
      const maxWorkers = Math.max(
        1,
        Math.min(BUNNY_MAX_CONCURRENT_WORKERS, config.maxConcurrentWorkers),
      );
      const shouldQueue = activeCount >= maxWorkers;

      const rendered = yield* workingState.renderForInjection({ spaceId: input.spaceId ?? null });
      const userVerbatim = config.lastUserVerbatim;
      const acceptanceCriteria = input.acceptanceCriteria?.trim() ?? "";
      const envelope = buildBunnyWorkerEnvelope({
        userVerbatim,
        renderedConstraints: rendered.text,
        goal: input.goal,
        acceptanceCriteria,
      });

      const workspaceStrategy =
        input.workspaceStrategy ?? (yield* resolveDefaultWorkspaceStrategy(projectId));
      const launchWorkspace: ThreadLaunchService.ThreadLaunchWorkspaceStrategy =
        workspaceStrategy === "worktree"
          ? {
              type: "worktree",
              baseRef: input.baseRef?.trim() || "HEAD",
              ...(input.branch ? { branch: input.branch } : {}),
            }
          : { type: "root" };

      const taskId = BunnyTaskId.make(`btask:${yield* random.uuidV4()}`);
      const launched = yield* threadLaunch
        .launch({
          commandId: CommandId.make(`bunny:worker:${taskId}`),
          projectId,
          title: input.title,
          titleRenamed: true,
          generateTitle: false,
          modelSelection: selectedModel,
          runtimeMode: "approval-required",
          interactionMode: "default",
          workspaceStrategy: launchWorkspace,
          ...(shouldQueue
            ? {}
            : {
                initialMessage: {
                  messageId: MessageId.make(`msg:bunny-init:${taskId}`),
                  senderThreadId: config.mainThreadId,
                  text: envelope,
                  attachments: [],
                },
              }),
          createdBy: "agent",
          creationSource: "server",
          launchedFrom: { threadId: config.mainThreadId },
        })
        .pipe(
          Effect.mapError((cause) =>
            fail(
              "internal_error",
              `Could not launch Bunny worker thread for "${input.title}".`,
              cause,
            ),
          ),
        );

      const now = DateTime.formatIso(yield* DateTime.now);
      const initialStatus: BunnyTaskStatus = shouldQueue ? "queued" : "running";
      const worktreePath = launched.projection.thread.worktreePath ?? null;
      const branchName = launched.projection.thread.branch ?? null;
      const rows = yield* sql`
        INSERT INTO bunny_tasks (
          task_id, space_id, worker_thread_id, project_id, title, goal,
          acceptance_criteria, user_verbatim, injected_constraints,
          workspace_strategy, worktree_path, branch_name, model_selection_json,
          status, latest_summary, created_at, updated_at
        )
        VALUES (
          ${taskId}, ${input.spaceId ?? null}, ${launched.threadId}, ${projectId}, ${input.title},
          ${input.goal}, ${acceptanceCriteria}, ${userVerbatim}, ${rendered.text},
          ${workspaceStrategy}, ${worktreePath}, ${branchName}, ${encodeModelSelection(selectedModel)},
          ${initialStatus}, ${shouldQueue ? "Queued behind concurrency limit." : null}, ${now}, ${now}
        )
        RETURNING
          task_id AS "id",
          space_id AS "spaceId",
          worker_thread_id AS "workerThreadId",
          project_id AS "projectId",
          title,
          goal,
          acceptance_criteria AS "acceptanceCriteria",
          user_verbatim AS "userVerbatim",
          injected_constraints AS "injectedConstraints",
          workspace_strategy AS "workspaceStrategy",
          worktree_path AS "worktreePath",
          branch_name AS "branchName",
          model_selection_json AS "modelSelectionJson",
          status,
          latest_summary AS "latestSummary",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
      `.pipe(
        Effect.mapError((cause) => fail("internal_error", "Could not persist Bunny task.", cause)),
      );
      const [saved] = yield* decodeTaskRowTuple(rows).pipe(
        Effect.mapError((cause) => fail("internal_error", "Saved Bunny task is invalid.", cause)),
      );
      yield* refreshRoleCache();
      yield* notifyChanged;
      return toTask(saved);
    },
  );

  const loadTask = Effect.fnUntraced(function* (taskId: BunnyTaskId) {
    const rows = yield* sql`
      SELECT
        task_id AS "id",
        space_id AS "spaceId",
        worker_thread_id AS "workerThreadId",
        project_id AS "projectId",
        title,
        goal,
        acceptance_criteria AS "acceptanceCriteria",
        user_verbatim AS "userVerbatim",
        injected_constraints AS "injectedConstraints",
        workspace_strategy AS "workspaceStrategy",
        worktree_path AS "worktreePath",
        branch_name AS "branchName",
        model_selection_json AS "modelSelectionJson",
        status,
        latest_summary AS "latestSummary",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM bunny_tasks
      WHERE task_id = ${taskId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => fail("internal_error", "Could not load Bunny task.", cause)),
    );
    if (rows.length === 0) {
      return yield* fail("not_found", `Bunny task ${taskId} was not found.`);
    }
    const [row] = yield* decodeTaskRowTuple(rows).pipe(
      Effect.mapError((cause) => fail("internal_error", "Stored Bunny task is invalid.", cause)),
    );
    return toTask(row);
  });

  const updateTaskStatus: BunnyService["Service"]["updateTaskStatus"] = Effect.fnUntraced(
    function* (input) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const rows = yield* sql`
        UPDATE bunny_tasks
        SET status = ${input.status},
            latest_summary = COALESCE(${input.latestSummary === undefined ? null : input.latestSummary}, latest_summary),
            updated_at = ${now}
        WHERE task_id = ${input.taskId}
        RETURNING
          task_id AS "id",
          space_id AS "spaceId",
          worker_thread_id AS "workerThreadId",
          project_id AS "projectId",
          title,
          goal,
          acceptance_criteria AS "acceptanceCriteria",
          user_verbatim AS "userVerbatim",
          injected_constraints AS "injectedConstraints",
          workspace_strategy AS "workspaceStrategy",
          worktree_path AS "worktreePath",
          branch_name AS "branchName",
          model_selection_json AS "modelSelectionJson",
          status,
          latest_summary AS "latestSummary",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
      `.pipe(
        Effect.mapError((cause) =>
          fail("internal_error", "Could not update Bunny task status.", cause),
        ),
      );
      if (rows.length === 0) {
        return yield* fail("not_found", `Bunny task ${input.taskId} was not found.`);
      }
      const [row] = yield* decodeTaskRowTuple(rows).pipe(
        Effect.mapError((cause) => fail("internal_error", "Updated Bunny task is invalid.", cause)),
      );
      yield* notifyChanged;
      return toTask(row);
    },
  );

  const sendTask: BunnyService["Service"]["sendTask"] = Effect.fn("BunnyService.sendTask")(
    function* (input) {
      const task = yield* loadTask(input.taskId);
      const rendered = yield* workingState.renderForInjection({ spaceId: task.spaceId });
      const message =
        rendered.text.trim().length > 0
          ? `<global_constraints>\n${rendered.text}\n</global_constraints>\n\n${input.instruction}`
          : input.instruction;
      yield* dispatchWorkerPrompt(task, message);
      return yield* updateTaskStatus({ taskId: task.id, status: "running" });
    },
  );

  const stopTask: BunnyService["Service"]["stopTask"] = Effect.fn("BunnyService.stopTask")(
    function* (input) {
      const task = yield* loadTask(input.taskId);
      yield* orchestrator
        .dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`bunny:stop:${task.id}:${yield* random.uuidV4()}`),
          threadId: task.workerThreadId,
        })
        .pipe(Effect.ignore);
      return yield* updateTaskStatus({
        taskId: task.id,
        status: "cancelled",
        latestSummary: input.reason ?? "Stopped by Bunny Chief.",
      });
    },
  );

  const inspectTask: BunnyService["Service"]["inspectTask"] = Effect.fn("BunnyService.inspectTask")(
    function* (taskId) {
      const task = yield* loadTask(taskId);
      const records = yield* projections
        .getThreadRecords(task.workerThreadId, ["runs", "messages", "turnItems"])
        .pipe(Effect.orElseSucceed(() => null));
      if (records === null) {
        return {
          task,
          workerStatus: "unknown",
          latestAssistantExcerpt: task.latestSummary ?? "",
          changedFiles: [],
        };
      }
      const latestRun = records.runs.at(-1);
      const latestAssistant = records.messages.findLast((m) => m.role === "assistant");
      const changedFiles = Array.from(
        new Set(
          records.turnItems.flatMap((item) => {
            if (item.type !== "file_change") return [];
            const record = item as { readonly path?: string };
            return typeof record.path === "string" ? [record.path] : [];
          }),
        ),
      ).slice(0, 50);
      return {
        task,
        workerStatus: latestRun?.status ?? "idle",
        latestAssistantExcerpt: (latestAssistant?.text ?? task.latestSummary ?? "").slice(0, 4_000),
        changedFiles,
      };
    },
  );

  const submitClaim: BunnyService["Service"]["submitClaim"] = Effect.fn("BunnyService.submitClaim")(
    function* (input) {
      const task = yield* loadTask(input.taskId);
      const now = DateTime.formatIso(yield* DateTime.now);
      const claimId = BunnyClaimId.make(`bclaim:${yield* random.uuidV4()}`);
      const checklistJson = encodeChecklist(input.acceptanceChecklist);

      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
            INSERT INTO bunny_claims (
              claim_id, task_id, space_id, worker_thread_id, title, goal,
              verification_summary, acceptance_checklist_json, status, feedback, created_at, decided_at
            )
            VALUES (
              ${claimId}, ${task.id}, ${task.spaceId}, ${task.workerThreadId}, ${input.title},
              ${task.goal}, ${input.verificationSummary}, ${checklistJson}, 'pending', NULL, ${now}, NULL
            )
          `;
            for (const d of input.deliverables) {
              const delId = BunnyDeliverableId.make(`bdel:${yield* random.uuidV4()}`);
              yield* sql`
              INSERT INTO bunny_deliverables (
                deliverable_id, claim_id, task_id, space_id, project_id, worker_thread_id,
                title, kind, path, summary, created_at
              )
              VALUES (
                ${delId}, ${claimId}, ${task.id}, ${task.spaceId}, ${task.projectId}, ${task.workerThreadId},
                ${d.title}, ${d.kind}, ${d.path ?? null}, ${d.summary}, ${now}
              )
            `;
            }
            yield* sql`
            UPDATE bunny_tasks
            SET status = 'claim_ready', latest_summary = ${input.verificationSummary}, updated_at = ${now}
            WHERE task_id = ${task.id}
          `;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            fail("internal_error", "Could not submit Bunny claim.", cause),
          ),
        );

      yield* notifyChanged;
      const snapshot = yield* getSnapshot();
      const created = snapshot.claims.find((c) => c.id === claimId);
      if (created === undefined) {
        return yield* fail("internal_error", "Submitted claim could not be read back.");
      }
      return created;
    },
  );

  const decideClaim: BunnyService["Service"]["decideClaim"] = Effect.fn("BunnyService.decideClaim")(
    function* (input) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const claimRows = yield* sql`
        SELECT
          claim_id AS "id",
          task_id AS "taskId",
          space_id AS "spaceId",
          worker_thread_id AS "workerThreadId",
          title,
          goal,
          verification_summary AS "verificationSummary",
          acceptance_checklist_json AS "acceptanceChecklistJson",
          status,
          feedback,
          created_at AS "createdAt",
          decided_at AS "decidedAt"
        FROM bunny_claims
        WHERE claim_id = ${input.claimId}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) => fail("internal_error", "Could not load Bunny claim.", cause)),
      );
      if (claimRows.length === 0) {
        return yield* fail("not_found", `Bunny claim ${input.claimId} was not found.`);
      }
      const [claim] = yield* decodeClaimRowTuple(claimRows).pipe(
        Effect.mapError((cause) => fail("internal_error", "Stored Bunny claim is invalid.", cause)),
      );
      const nextClaimStatus: BunnyClaimStatus =
        input.action === "claim" ? "claimed" : "rework_requested";
      const nextTaskStatus: BunnyTaskStatus =
        input.action === "claim" ? "claimed" : "rework_requested";
      const feedback = input.feedback?.trim() || null;

      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
            UPDATE bunny_claims
            SET status = ${nextClaimStatus}, feedback = ${feedback}, decided_at = ${now}
            WHERE claim_id = ${input.claimId}
          `;
            yield* sql`
            UPDATE bunny_tasks
            SET status = ${nextTaskStatus}, updated_at = ${now}
            WHERE task_id = ${claim.taskId}
          `;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            fail("internal_error", "Could not update Bunny claim.", cause),
          ),
        );

      if (input.action === "rework") {
        const task = yield* loadTask(claim.taskId);
        const reworkPrompt = [
          "<claim_rework_requested>",
          feedback ??
            "The user requested rework on this claim. Re-check acceptance criteria and address gaps.",
          "</claim_rework_requested>",
        ].join("\n");
        yield* dispatchWorkerPrompt(task, reworkPrompt).pipe(Effect.ignore);
      }

      yield* notifyChanged;
      const snapshot = yield* getSnapshot();
      const updated = snapshot.claims.find((c) => c.id === input.claimId);
      if (updated === undefined) {
        return yield* fail("internal_error", "Updated claim could not be read back.");
      }
      return updated;
    },
  );

  const findTaskByWorkerThread: BunnyService["Service"]["findTaskByWorkerThread"] =
    Effect.fnUntraced(function* (workerThreadId) {
      const rows = yield* sql`
        SELECT
          task_id AS "id",
          space_id AS "spaceId",
          worker_thread_id AS "workerThreadId",
          project_id AS "projectId",
          title,
          goal,
          acceptance_criteria AS "acceptanceCriteria",
          user_verbatim AS "userVerbatim",
          injected_constraints AS "injectedConstraints",
          workspace_strategy AS "workspaceStrategy",
          worktree_path AS "worktreePath",
          branch_name AS "branchName",
          model_selection_json AS "modelSelectionJson",
          status,
          latest_summary AS "latestSummary",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM bunny_tasks
        WHERE worker_thread_id = ${workerThreadId}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) => fail("internal_error", "Could not query worker task.", cause)),
      );
      if (rows.length === 0) return null;
      const [row] = yield* decodeTaskRowTuple(rows).pipe(
        Effect.mapError((cause) => fail("internal_error", "Stored worker task is invalid.", cause)),
      );
      return toTask(row);
    });

  const recordInboxItem: BunnyService["Service"]["recordInboxItem"] = Effect.fn(
    "BunnyService.recordInboxItem",
  )(function* (input) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const id = BunnyInboxItemId.make(`binbox:${yield* random.uuidV4()}`);
    const status: BunnyInboxStatus = input.severity === "urgent_gate" ? "surfaced" : "pending";
    const rows = yield* sql`
      INSERT INTO bunny_inbox (
        item_id, task_id, worker_thread_id, severity, runtime_request_id,
        summary, detail, status, created_at, resolved_at
      )
      VALUES (
        ${id}, ${input.taskId}, ${input.workerThreadId}, ${input.severity},
        ${input.runtimeRequestId ?? null}, ${input.summary}, ${input.detail},
        ${status}, ${now}, NULL
      )
      RETURNING
        item_id AS "id",
        task_id AS "taskId",
        worker_thread_id AS "workerThreadId",
        severity,
        runtime_request_id AS "runtimeRequestId",
        summary,
        detail,
        status,
        created_at AS "createdAt",
        resolved_at AS "resolvedAt"
    `.pipe(
      Effect.mapError((cause) =>
        fail("internal_error", "Could not insert Bunny inbox item.", cause),
      ),
    );
    const [saved] = yield* decodeInboxRowTuple(rows).pipe(
      Effect.mapError((cause) =>
        fail("internal_error", "Saved Bunny inbox item is invalid.", cause),
      ),
    );
    yield* notifyChanged;
    return toInboxItem(saved);
  });

  const resolveInboxItem: BunnyService["Service"]["resolveInboxItem"] = Effect.fn(
    "BunnyService.resolveInboxItem",
  )(function* (id) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      UPDATE bunny_inbox
      SET status = 'resolved', resolved_at = ${now}
      WHERE item_id = ${id}
    `.pipe(
      Effect.mapError((cause) =>
        fail("internal_error", "Could not resolve Bunny inbox item.", cause),
      ),
    );
    yield* notifyChanged;
    return yield* getSnapshot();
  });

  const resolveInboxByRuntimeRequest: BunnyService["Service"]["resolveInboxByRuntimeRequest"] =
    Effect.fnUntraced(function* (runtimeRequestId) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        UPDATE bunny_inbox
        SET status = 'resolved', resolved_at = ${now}
        WHERE runtime_request_id = ${runtimeRequestId} AND status != 'resolved'
      `.pipe(
        Effect.mapError((cause) =>
          fail("internal_error", "Could not resolve Bunny inbox items for runtime request.", cause),
        ),
      );
      yield* notifyChanged;
    });

  const drainQueuedTasks: BunnyService["Service"]["drainQueuedTasks"] = Effect.fn(
    "BunnyService.drainQueuedTasks",
  )(function* () {
    const config = yield* loadConfig();
    if (config === null) return 0;
    const tasks = yield* listTasks();
    const activeCount = tasks.filter((t) => ACTIVE_EXECUTION_STATUSES.has(t.status)).length;
    const maxWorkers = Math.max(
      1,
      Math.min(BUNNY_MAX_CONCURRENT_WORKERS, config.maxConcurrentWorkers),
    );
    let available = Math.max(0, maxWorkers - activeCount);
    if (available === 0) return 0;

    const queued = tasks
      .filter((t) => t.status === "queued")
      .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));

    let started = 0;
    for (const task of queued) {
      if (available <= 0) break;
      const envelope = buildBunnyWorkerEnvelope({
        userVerbatim: task.userVerbatim,
        renderedConstraints: task.injectedConstraints,
        goal: task.goal,
        acceptanceCriteria: task.acceptanceCriteria,
      });
      yield* dispatchWorkerPrompt(task, envelope).pipe(Effect.ignore);
      yield* updateTaskStatus({ taskId: task.id, status: "running", latestSummary: null });
      available--;
      started++;
    }
    return started;
  });

  return BunnyService.of({
    getSnapshot,
    subscribeSnapshot,
    roleOfThread,
    getMainThreadId,
    initialize,
    updateRouting,
    upsertSpace,
    archiveSpace,
    upsertWorkingState,
    resolveWorkingState,
    recordUserVerbatim,
    buildChiefTurnReminder,
    createTask,
    sendTask,
    stopTask,
    inspectTask,
    submitClaim,
    decideClaim,
    findTaskByWorkerThread,
    updateTaskStatus,
    recordInboxItem,
    resolveInboxItem,
    resolveInboxByRuntimeRequest,
    drainQueuedTasks,
    notifyChanged: Effect.fn("BunnyService.notifyChanged")(() => notifyChanged),
  });
});

export const layer = Layer.effect(BunnyService, make);
