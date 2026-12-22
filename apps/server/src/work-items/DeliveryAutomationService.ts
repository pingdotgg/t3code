import {
  CommandId,
  DeliveryScope,
  isMeituanServiceEnabled,
  WorkItem,
  WorkItemCommandInput,
  IssueSource,
  type WorkItemCreateIssueInput,
  type WorkItemCreateMcmPlanInput,
  type WorkItemCreateMcmPlanResult,
  WorkItemError,
  WorkItemIssueInput,
  WorkItemIssueResult,
  BranchIssueRef,
  ProjectId,
  RequirementIssueError,
  ThreadId,
  parseBranchIssueUrl,
  type WorkItemMutationResult,
} from "@t3tools/contracts";
import { resolveMis } from "@t3tools/source-control-meituan/shared/definition";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Issues from "../sourceControl/IssueService.ts";
import * as WorkItems from "./WorkItemService.ts";
import * as Providers from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Settings from "../serverSettings.ts";
import { MeituanOidcService } from "../meituan/MeituanOidcService.ts";
import { resolveBotModelSelection } from "../assistant/BotService.ts";
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
import { executionIsActive } from "./decide.ts";
import { decideDelivery, isReleaseSkipped } from "./deliveryDecision.ts";

const decodeItemJson = Schema.decodeEffect(Schema.fromJsonString(WorkItem));
const encodeSourceJson = Schema.encodeEffect(Schema.fromJsonString(IssueSource));
const encodeCommandJson = Schema.encodeEffect(Schema.fromJsonString(WorkItemCommandInput));
const decodeCommandJson = Schema.decodeEffect(Schema.fromJsonString(WorkItemCommandInput));
const encodeScopeJson = Schema.encodeEffect(Schema.fromJsonString(DeliveryScope));
const isWorkItemError = Schema.is(WorkItemError);
const isRequirementIssueError = Schema.is(RequirementIssueError);
const decodeSourceJson = Schema.decodeEffect(Schema.fromJsonString(IssueSource));
const decodeIssueJson = Schema.decodeEffect(Schema.fromJsonString(BranchIssueRef));
const encodeIssueJson = Schema.encodeEffect(Schema.fromJsonString(BranchIssueRef));
const decodeIssueThreadAction = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ threadId: Schema.String })),
);
const encodeIssueThreadAction = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ threadId: Schema.String })),
);
const mepTimeZone = DateTime.zoneMakeNamedUnsafe("Asia/Shanghai");

export class DeliveryAutomationService extends Context.Service<
  DeliveryAutomationService,
  {
    readonly createIssue: (
      input: WorkItemCreateIssueInput,
    ) => Effect.Effect<WorkItemMutationResult, WorkItemError>;
    /** Create one external issue from a proposal, with or without a source conversation. */
    readonly createIssueFromProposal: (input: {
      readonly commandId: CommandId;
      readonly projectId: ProjectId;
      readonly source: IssueSource;
      readonly title: string;
      readonly body?: string | undefined;
      readonly sourceThreadId?: ThreadId | undefined;
    }) => Effect.Effect<
      { readonly item: WorkItem; readonly threadId: ThreadId | null },
      WorkItemError
    >;
    readonly issueAction: (
      input: WorkItemIssueInput,
      callerThreadId: ThreadId,
    ) => Effect.Effect<typeof WorkItemIssueResult.Type, WorkItemError>;
    readonly createMcmPlan: (
      input: WorkItemCreateMcmPlanInput,
    ) => Effect.Effect<WorkItemCreateMcmPlanResult, WorkItemError>;
  }
>()("t3/work-items/DeliveryAutomationService") {}

export const layer = Layer.effect(
  DeliveryAutomationService,
  Effect.gen(function* () {
    const items = yield* WorkItems.WorkItemService;
    const threads = yield* Threads.ThreadManagementService;
    const issues = yield* Issues.IssueService;
    const sql = yield* SqlClient.SqlClient;
    const providers = yield* Providers.ProviderInstanceRegistry;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const settings = yield* Settings.ServerSettingsService;
    const meituanOidc = yield* MeituanOidcService;
    const mcmSerial = yield* Semaphore.make(1);
    const mepGuidanceFor = Effect.fnUntraced(function* (source: IssueSource) {
      if (source.provider !== "meituan") return "";
      const oidcMis = yield* meituanOidc.readStatus.pipe(
        Effect.map((snapshot) => snapshot.mis),
        Effect.orElseSucceed(() => null),
      );
      const mis = yield* settings.getSettings.pipe(
        Effect.map((saved) => resolveMis(saved.sourceControlHosts.meituan, oidcMis)),
        Effect.orElseSucceed(() => resolveMis(undefined, oidcMis)),
      );
      const today = DateTime.setZone(yield* DateTime.now, mepTimeZone);
      const weekday = DateTime.toParts(today).weekDay || 7;
      const friday = DateTime.formatIsoDate(DateTime.add(today, { days: 5 - weekday }));
      return [
        "For a Meituan REQUIREMENT, preserve any explicit assignee or expected development end date from the conversation.",
        mis
          ? `The destination environment's Meituan integration identifies the user as MIS "${mis}". Use it in action.assignees when the user says "assign to me" or gives no assignee; do not also send fields.assigned.`
          : 'If the assignee is omitted or the user says "assign to me", ask for the MIS because the destination environment has no available Meituan MIS. Do not guess from local usernames or messages.',
        `In Asia/Shanghai, today is ${DateTime.formatIsoDate(today)} and this Friday is ${friday}. For the expected development end date (预计开发结束), use action.fields.customField13642 with a YYYY-MM-DD value, not the task's expectClose or the release date. Use this Friday when no date is specified; if it has passed, ask for a date rather than submitting a past default.`,
      ].join(" ");
    });
    const issueCreationAssignment = (itemId: string, sourceJson: string) =>
      `Create one external issue for this request using ONLY ${sourceJson}. Use work_item_issue with id ${itemId}: metadata reads the required subtype and fields; create submits the draft and links it automatically. Ask only for missing required fields unless the guidance below requires clarification. If creation is uncertain, check the platform and use recover with its canonical URL; never blindly retry. This side chat remains read-only for code. Do not use a CLI, modify code, start development, or create another task.`;
    const createIssue = Effect.fn("DeliveryAutomationService.createIssue")(
      function* (input: WorkItemCreateIssueInput) {
        const thread = yield* threads.getThreadShell(input.threadId);
        if (thread === null)
          return yield* new WorkItemError({
            code: "not_found",
            message: "Conversation unavailable.",
          });
        const configured = yield* issues.sources({ projectIds: [thread.projectId] });
        if (
          !configured[0]?.sources.some(
            (source) =>
              source.provider === input.source.provider &&
              source.scope === input.source.scope &&
              source.host === input.source.host,
          )
        )
          return yield* new WorkItemError({
            code: "invalid_request",
            message: "Choose an issue source configured for this project.",
          });
        const creationKey = `delivery:issue:${input.threadId}:${input.source.provider}:${input.source.host}:${input.source.scope}`;
        const createId = CommandId.make(`${creationKey}:create`);
        const saved = yield* sql<{
          result_json: string;
        }>`SELECT result_json FROM work_item_commands WHERE command_id = ${createId}`;
        let item: WorkItem;
        if (saved[0]) {
          item = yield* decodeItemJson(saved[0].result_json);
          if (item.sources[0]?.threadId !== input.threadId)
            return yield* new WorkItemError({
              code: "conflict",
              message: "This creation identifier belongs to another conversation.",
            });
        } else {
          const parentId = thread.lineage.sideChat
            ? (thread.lineage.parentThreadId ?? thread.id)
            : thread.id;
          const parent = yield* threads.getThreadRecords(parentId, ["runs"]);
          if (
            parent.thread.lineage.sideChat ||
            parent.thread.lineage.relationshipToParent === "subagent" ||
            parent.thread.delegatedFrom
          )
            return yield* new WorkItemError({
              code: "invalid_request",
              message: "Create issues from a top-level conversation.",
            });
          if (orchestrationV2WorktreePending(parent.thread.worktreePath, parent.runs))
            return yield* new WorkItemError({
              code: "invalid_request",
              message: "Wait for the conversation's worktree to finish preparing, then try again.",
            });
          const instance = yield* providers.getInstance(thread.modelSelection.instanceId);
          const capabilities = instance
            ? yield* instance.orchestrationAdapter.getCapabilities()
            : undefined;
          if (capabilities?.runtimePolicy.supportsReadOnly !== true)
            return yield* new WorkItemError({
              code: "invalid_request",
              message: "Choose a provider that supports read-only side chats, then try again.",
            });
          const records = yield* threads.getThreadRecords(input.threadId, ["messages"]);
          const context = records.messages
            .filter((message) => !message.streaming)
            .map((message) => `${message.role}: ${message.text}`)
            .join("\n\n")
            .slice(-16000);
          item = (yield* items.mutate({
            type: "create",
            commandId: createId,
            projectId: thread.projectId,
            title: thread.title.slice(0, 300) || "Create issue",
            description: context,
            constraints: [],
            acceptanceCriteria: [],
            priority: "P2",
            sources: [{ threadId: thread.id, title: thread.title.slice(0, 300) }],
          })).item;
        }
        const sourceJson = yield* encodeSourceJson(input.source);
        const mepGuidance = yield* mepGuidanceFor(input.source);
        const start: WorkItemCommandInput = {
          type: "start",
          commandId: CommandId.make(`${creationKey}:start`),
          id: item.id,
          specRevision: item.specRevision,
          participants: [
            {
              modelSelection: thread.modelSelection,
              runtimeMode: thread.runtimeMode,
              interactionMode: "default",
              workspaceStrategy: { type: "root" },
              sideChatOf: thread.lineage.sideChat
                ? (thread.lineage.parentThreadId ?? thread.id)
                : thread.id,
              assignment: [issueCreationAssignment(item.id, sourceJson), mepGuidance]
                .filter(Boolean)
                .join("\n\n"),
            },
          ],
        };
        yield* sql`INSERT OR IGNORE INTO work_item_delivery_actions (work_item_id, scope_revision, kind, payload_json) VALUES (${item.id}, 0, 'issue_source', ${sourceJson})`;
        yield* sql`INSERT OR IGNORE INTO work_item_delivery_actions (work_item_id, scope_revision, kind, payload_json) VALUES (${item.id}, 0, 'create_issue', ${yield* encodeCommandJson(start)})`;
        const action = yield* sql<{
          payload_json: string;
        }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND scope_revision = 0 AND kind = 'create_issue'`;
        if (!action[0])
          return yield* new WorkItemError({
            code: "persistence",
            message: "Issue creation action was not saved.",
          });
        let startAction = yield* decodeCommandJson(action[0].payload_json);
        const current = yield* items.get(item.id);
        if (current.delivery) return { item: current };
        const execution = current.executions.at(-1);
        if (startAction.type === "start" && execution?.runId) {
          const sideChat = yield* threads.getThreadShell(execution.threadId);
          if (sideChat === null || sideChat.deletedAt !== null) {
            startAction = {
              ...startAction,
              commandId: CommandId.make(`${creationKey}:start:${execution.id}`),
              specRevision: current.specRevision,
            };
          }
        }
        const result = yield* items.mutate(startAction);
        return { item: yield* items.get(result.item.id) };
      },
      Effect.mapError((cause) =>
        isWorkItemError(cause)
          ? cause
          : new WorkItemError({
              code: "execution",
              message: "Could not prepare issue creation. Check the project source and provider.",
              cause,
            }),
      ),
    );
    const createIssueFromProposal = Effect.fn("DeliveryAutomationService.createIssueFromProposal")(
      function* (input: {
        commandId: CommandId;
        projectId: ProjectId;
        source: IssueSource;
        title: string;
        body?: string | undefined;
        sourceThreadId?: ThreadId | undefined;
      }) {
        const configured = yield* issues.sources({ projectIds: [input.projectId] });
        if (
          !configured[0]?.sources.some(
            (source) =>
              source.provider === input.source.provider &&
              source.scope === input.source.scope &&
              source.host === input.source.host,
          )
        )
          return yield* new WorkItemError({
            code: "invalid_request",
            message: "Choose an issue source configured for this project.",
          });

        type StartParticipant = Extract<
          WorkItemCommandInput,
          { type: "start" }
        >["participants"][number];
        type ParticipantBase = Omit<StartParticipant, "assignment" | "sideChatOf">;
        // A proposal always creates its own issue; the source conversation only lends a read-only
        // side chat when it is a valid top-level thread with a ready worktree.
        let sideChatOf: ThreadId | undefined;
        let sourceThreadTitle: string | undefined;
        let participant: ParticipantBase | undefined;
        if (input.sourceThreadId !== undefined) {
          const thread = yield* threads.getThreadShell(input.sourceThreadId);
          const eligible =
            thread !== null &&
            thread.deletedAt === null &&
            thread.archivedAt === null &&
            thread.projectId === input.projectId &&
            thread.lineage.sideChat !== true &&
            thread.lineage.relationshipToParent !== "subagent" &&
            thread.delegatedFrom === undefined;
          if (eligible) {
            const records = yield* threads
              .getThreadRecords(input.sourceThreadId, ["runs"])
              .pipe(Effect.orElseSucceed(() => null));
            const instance = yield* providers.getInstance(thread.modelSelection.instanceId);
            const capabilities = instance
              ? yield* instance.orchestrationAdapter.getCapabilities()
              : undefined;
            if (
              records !== null &&
              !orchestrationV2WorktreePending(thread.worktreePath, records.runs) &&
              capabilities?.runtimePolicy.supportsReadOnly === true
            ) {
              sideChatOf = input.sourceThreadId;
              sourceThreadTitle = thread.title.slice(0, 300);
              participant = {
                modelSelection: thread.modelSelection,
                runtimeMode: thread.runtimeMode,
                interactionMode: "default",
                workspaceStrategy: { type: "root" },
              };
            }
          }
        }

        if (participant === undefined) {
          const providersList = yield* providerRegistry.getProviders;
          const modelSelection = resolveBotModelSelection({
            settings: yield* settings.getSettings,
            providers: providersList,
            projectId: input.projectId,
            now: DateTime.toEpochMillis(yield* DateTime.now),
          });
          if (modelSelection === null)
            return yield* new WorkItemError({
              code: "invalid_request",
              message: "No provider or model is available to create this issue.",
            });
          if (
            providersList.find((provider) => provider.instanceId === modelSelection.instanceId)
              ?.supportsReadOnly !== true
          )
            return yield* new WorkItemError({
              code: "invalid_request",
              message: "Choose a provider that supports read-only side chats, then try again.",
            });
          participant = {
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "plan",
            workspaceStrategy: { type: "root" },
            readOnlyWorkspace: true,
          };
        }

        let description = input.body ?? "";
        // Only copy a source conversation that was accepted as this proposal's side chat.
        // A cross-project or deleted source must not leak its messages into the issue.
        if (description.trim() === "" && sideChatOf !== undefined) {
          const records = yield* threads
            .getThreadRecords(sideChatOf, ["messages"])
            .pipe(Effect.orElseSucceed(() => null));
          if (records !== null)
            description = records.messages
              .filter((message) => !message.streaming)
              .map((message) => `${message.role}: ${message.text}`)
              .join("\n\n")
              .slice(-16000);
        }

        const item = (yield* items.mutate({
          type: "create",
          commandId: CommandId.make(`delivery:proposal:${input.commandId}:create`),
          projectId: input.projectId,
          title: input.title,
          description,
          constraints: [],
          acceptanceCriteria: [],
          priority: "P2",
          sources:
            sideChatOf === undefined
              ? []
              : [{ threadId: sideChatOf, title: sourceThreadTitle ?? input.title.slice(0, 300) }],
        })).item;
        const sourceJson = yield* encodeSourceJson(input.source);
        const mepGuidance = yield* mepGuidanceFor(input.source);
        const start: WorkItemCommandInput = {
          type: "start",
          commandId: CommandId.make(`delivery:proposal:${input.commandId}:start`),
          id: item.id,
          specRevision: item.specRevision,
          participants: [
            {
              ...participant,
              ...(sideChatOf === undefined ? {} : { sideChatOf }),
              assignment: [issueCreationAssignment(item.id, sourceJson), mepGuidance]
                .filter(Boolean)
                .join("\n\n"),
            },
          ],
        };
        yield* sql`INSERT OR IGNORE INTO work_item_delivery_actions (work_item_id, scope_revision, kind, payload_json) VALUES (${item.id}, 0, 'issue_source', ${sourceJson})`;
        yield* sql`INSERT OR IGNORE INTO work_item_delivery_actions (work_item_id, scope_revision, kind, payload_json) VALUES (${item.id}, 0, 'create_issue', ${yield* encodeCommandJson(start)})`;
        const beforeStart = yield* items.get(item.id);
        let current = beforeStart;
        let startedThreadId: ThreadId | null = null;
        if (beforeStart.delivery === undefined) {
          const priorExecutionIds = new Set(beforeStart.executions.map((entry) => entry.id));
          // Record the started execution's exact thread in the same interruptible-free step as
          // the start itself, so an interruption or a concurrent execution can never leave the
          // issue-creation thread unauthorized.
          current = yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const started = yield* items.mutate(start);
              const execution =
                started.item.executions.find((entry) => !priorExecutionIds.has(entry.id)) ??
                started.item.executions.at(-1);
              if (execution !== undefined) {
                startedThreadId = execution.threadId;
                const threadPayload = yield* encodeIssueThreadAction({
                  threadId: String(execution.threadId),
                });
                yield* sql`INSERT OR IGNORE INTO work_item_delivery_actions (work_item_id, scope_revision, kind, payload_json) VALUES (${item.id}, 0, 'create_issue_thread', ${threadPayload})`;
              }
              return started.item;
            }),
          );
        }
        const executionThreadId = startedThreadId ?? current.executions.at(-1)?.threadId ?? null;
        return { item: current, threadId: executionThreadId };
      },
      Effect.mapError((cause) =>
        isWorkItemError(cause)
          ? cause
          : new WorkItemError({
              code: "execution",
              message: "Could not create the issue. Check the project source and provider.",
              cause,
            }),
      ),
    );

    const issueAction = Effect.fn("DeliveryAutomationService.issueAction")(
      function* (input: WorkItemIssueInput, callerThreadId: ThreadId) {
        const item = yield* items.get(input.id);
        const authorizedRows = yield* sql<{
          payload_json: string;
        }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND scope_revision = 0 AND kind = 'create_issue_thread' LIMIT 1`;
        const authorizedThreadId = authorizedRows[0]
          ? (yield* decodeIssueThreadAction(authorizedRows[0].payload_json)).threadId
          : null;
        // Only the legacy side-chat path or the exact proposal execution may create this issue.
        // Any other execution on the same task must not be able to cross the boundary.
        if (
          !item.executions.some(
            (entry) =>
              entry.threadId === callerThreadId &&
              (entry.sideChatOf !== undefined ||
                (authorizedThreadId !== null && String(entry.threadId) === authorizedThreadId)),
          )
        )
          return yield* new WorkItemError({
            code: "invalid_request",
            message: "Use the issue creation side chat assigned to this task.",
          });
        const rows = yield* sql<{
          payload_json: string;
        }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND scope_revision = 0 AND kind = 'issue_source'`;
        if (!rows[0])
          return yield* new WorkItemError({
            code: "invalid_request",
            message: "This task has no issue creation authorization.",
          });
        const source = yield* decodeSourceJson(rows[0].payload_json);
        const target = {
          projectId: item.projectId,
          provider: source.provider,
          scope: source.scope,
          host: source.host,
        };
        const action = input.action;
        if (action.operation === "metadata")
          return yield* issues.metadata({ ...action, ...target });
        if (item.delivery?.issue) return { item };
        let issue: BranchIssueRef;
        const created = yield* sql<{
          payload_json: string;
        }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND scope_revision = 0 AND kind = 'issue_created'`;
        if (created[0]) issue = yield* decodeIssueJson(created[0].payload_json);
        else {
          if (action.operation === "recover") {
            const parsed = parseBranchIssueUrl(action.url);
            if (
              !parsed ||
              parsed.provider !== source.provider ||
              parsed.repository !== source.scope ||
              new URL(parsed.url).hostname !== source.host
            )
              return yield* new WorkItemError({
                code: "invalid_request",
                message: "Use an issue URL from this task's configured destination.",
              });
            yield* issues.read({ ...target, id: parsed.id, includeTransitions: false });
            issue = parsed;
          } else {
            const claimed = yield* sql<{
              work_item_id: string;
            }>`INSERT OR IGNORE INTO work_item_delivery_actions (work_item_id, scope_revision, kind, payload_json) VALUES (${item.id}, 0, 'issue_create_attempt', '{}') RETURNING work_item_id`;
            if (!claimed[0])
              return yield* new WorkItemError({
                code: "execution",
                message:
                  "Creation may have succeeded. Check the platform and recover its canonical URL; do not create again.",
              });
            const result = yield* issues.create({ ...action, ...target }).pipe(
              Effect.catch((error) =>
                Effect.gen(function* () {
                  if (error.reason !== "outcome-unknown")
                    yield* sql`DELETE FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND scope_revision = 0 AND kind = 'issue_create_attempt'`;
                  return yield* error;
                }),
              ),
            );
            issue = {
              provider: source.provider,
              repository: source.scope,
              id: result.id,
              url: result.url,
            };
          }
          yield* sql`INSERT OR IGNORE INTO work_item_delivery_actions (work_item_id, scope_revision, kind, payload_json) VALUES (${item.id}, 0, 'issue_created', ${yield* encodeIssueJson(issue)})`;
        }
        return yield* items.mutate({
          type: "link_issue",
          commandId: CommandId.make(`issue-created:${item.id}:${issue.id}`),
          id: item.id,
          expectedVersion: (yield* items.get(item.id)).version,
          issue,
        });
      },
      Effect.mapError((cause) =>
        isWorkItemError(cause)
          ? cause
          : new WorkItemError({
              code: "execution",
              message: isRequirementIssueError(cause)
                ? `${cause.message}${cause.fields ? ` ${JSON.stringify(cause.fields)}` : ""}`
                : "Could not complete issue creation.",
              cause,
            }),
      ),
    );
    const mcmAssignment = (itemId: string, issueUrl: string, scopeJson: string) =>
      `Use the mcm-cli skill to find or create draft MCM plans for ${issueUrl}. Delivery scope: ${scopeJson}. All necessary PRs have merged. Only create plans; do not submit, approve or execute them. First check existing plans covering these exact PRs and services. Reuse matching plans. If a creation result is uncertain, investigate before retrying. Ask the user for missing information. Report plan IDs using work_item_report_release for work item ${itemId}, reading its latest version first. Do not edit code or expand the delivery scope.`;
    const createMcmPlan = Effect.fn("DeliveryAutomationService.createMcmPlan")(
      function* (input: WorkItemCreateMcmPlanInput) {
        return yield* mcmSerial.withPermits(1)(
          Effect.gen(function* () {
            const item = yield* items.get(input.id);
            const delivery = item.delivery;
            if (item.archived)
              return yield* new WorkItemError({
                code: "invalid_state",
                message: "Restore this task before changing it.",
              });
            if (delivery === undefined)
              return yield* new WorkItemError({
                code: "invalid_state",
                message: "Link an external issue first.",
              });
            if (delivery.issue.provider !== "meituan")
              return yield* new WorkItemError({
                code: "invalid_state",
                message: "Creating an MCM plan is only available for ONES deliveries.",
              });
            if (!isMeituanServiceEnabled(yield* settings.getSettings, "requirements"))
              return yield* new WorkItemError({
                code: "invalid_state",
                message: "Enable the Meituan requirements integration first.",
              });
            if (item.status === "done")
              return yield* new WorkItemError({
                code: "invalid_state",
                message: "This task is already complete.",
              });
            const scope = delivery.scope;
            const decision = decideDelivery(
              delivery.issue.provider,
              scope,
              delivery.evidence,
              delivery.externalStateCategory,
              { releaseSkipped: isReleaseSkipped(delivery) },
            );
            if (
              decision.progress !== "awaiting_plan" &&
              decision.progress !== "awaiting_release" &&
              decision.progress !== "partially_released"
            )
              return yield* new WorkItemError({
                code: "invalid_state",
                message:
                  decision.progress === "needs_confirmation"
                    ? "Confirm the delivery scope first."
                    : decision.progress === "awaiting_merge"
                      ? "Wait for every required pull request to merge before creating an MCM plan."
                      : decision.progress === "delivery_exception"
                        ? "Resolve the delivery exception first."
                        : "This delivery is already complete.",
              });
            const deliveryExecutions = item.executions.filter(
              (execution) => execution.deliveryRevision === scope.revision,
            );
            const activeExecution = deliveryExecutions.findLast(executionIsActive);
            if (activeExecution !== undefined)
              return { item, threadId: activeExecution.threadId, reused: true } as const;
            const resolveParticipant = Effect.fnUntraced(function* () {
              for (const source of item.sources) {
                const thread = yield* threads.getThreadShell(source.threadId);
                if (thread !== null && thread.deletedAt === null)
                  return {
                    modelSelection: thread.modelSelection,
                    runtimeMode: thread.runtimeMode,
                    interactionMode: "default" as const,
                    workspaceStrategy: { type: "root" as const },
                  };
              }
              const providersList = yield* providerRegistry.getProviders;
              const modelSelection = resolveBotModelSelection({
                settings: yield* settings.getSettings,
                providers: providersList,
                projectId: item.projectId,
                now: DateTime.toEpochMillis(yield* DateTime.now),
              });
              if (modelSelection === null)
                return yield* new WorkItemError({
                  code: "invalid_request",
                  message: "No provider or model is available to create the MCM plan.",
                });
              return {
                modelSelection,
                runtimeMode: "approval-required" as const,
                interactionMode: "default" as const,
                workspaceStrategy: { type: "root" as const },
              };
            });
            const buildCommand = (
              commandId: CommandId,
              participant: Omit<
                Extract<WorkItemCommandInput, { type: "start" }>["participants"][number],
                "assignment"
              >,
              scopeJson: string,
            ): WorkItemCommandInput => ({
              type: "start",
              commandId,
              id: item.id,
              specRevision: item.specRevision,
              deliveryRevision: scope.revision,
              participants: [
                {
                  ...participant,
                  assignment: mcmAssignment(item.id, delivery.issue.url, scopeJson),
                },
              ],
            });
            const savedAction = yield* sql<{
              payload_json: string;
            }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND scope_revision = ${scope.revision} AND kind = 'create_mcm'`;
            const latest = deliveryExecutions.at(-1);
            let command: WorkItemCommandInput;
            if (latest !== undefined) {
              if (latest.status === "completed") {
                const thread = yield* threads.getThreadShell(latest.threadId);
                if (thread !== null && thread.deletedAt === null)
                  return { item, threadId: latest.threadId, reused: true } as const;
              }
              const scopeJson = yield* encodeScopeJson(scope);
              const participant = yield* resolveParticipant();
              command = buildCommand(
                CommandId.make(`delivery:mcm:${item.id}:${scope.revision}:retry:${latest.id}`),
                participant,
                scopeJson,
              );
              yield* sql`INSERT INTO work_item_delivery_actions (work_item_id, scope_revision, kind, payload_json) VALUES (${item.id}, ${scope.revision}, 'create_mcm', ${yield* encodeCommandJson(command)}) ON CONFLICT(work_item_id, scope_revision, kind) DO UPDATE SET payload_json = excluded.payload_json`;
            } else if (savedAction[0] !== undefined) {
              command = yield* decodeCommandJson(savedAction[0].payload_json);
              if (command.type === "start" && command.specRevision !== item.specRevision) {
                command = { ...command, specRevision: item.specRevision };
                yield* sql`UPDATE work_item_delivery_actions SET payload_json = ${yield* encodeCommandJson(command)} WHERE work_item_id = ${item.id} AND scope_revision = ${scope.revision} AND kind = 'create_mcm'`;
              }
            } else {
              const scopeJson = yield* encodeScopeJson(scope);
              const participant = yield* resolveParticipant();
              const initial = buildCommand(
                CommandId.make(`delivery:mcm:${item.id}:${scope.revision}`),
                participant,
                scopeJson,
              );
              yield* sql`INSERT OR IGNORE INTO work_item_delivery_actions (work_item_id, scope_revision, kind, payload_json) VALUES (${item.id}, ${scope.revision}, 'create_mcm', ${yield* encodeCommandJson(initial)})`;
              const saved = yield* sql<{
                payload_json: string;
              }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND scope_revision = ${scope.revision} AND kind = 'create_mcm'`;
              if (!saved[0])
                return yield* new WorkItemError({
                  code: "persistence",
                  message: "The MCM plan action was not saved.",
                });
              command = yield* decodeCommandJson(saved[0].payload_json);
            }
            yield* items.mutate(command);
            let current = yield* items.get(item.id);
            if (current.delivery?.scope.revision === scope.revision && current.delivery.syncError) {
              current = yield* items.recordDelivery(current.id, current.version, {
                ...current.delivery,
                syncError: null,
              });
            }
            const execution = current.executions.findLast(
              (entry) => entry.deliveryRevision === scope.revision,
            );
            if (execution === undefined)
              return yield* new WorkItemError({
                code: "execution",
                message: "The MCM plan session did not start.",
              });
            return { item: current, threadId: execution.threadId, reused: false } as const;
          }),
        );
      },
      Effect.mapError((cause) =>
        isWorkItemError(cause)
          ? cause
          : new WorkItemError({
              code: "execution",
              message: "Could not create the MCM plan. Check the issue and provider.",
              cause,
            }),
      ),
    );
    return { createIssue, createIssueFromProposal, issueAction, createMcmPlan };
  }),
);
