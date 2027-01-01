import type { ToolApprovalDecision, ToolApprovalRequest } from "@cursor/sdk";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type {
  ProviderApprovalDecision,
  ProviderApprovalOption,
  ProviderRequestKind,
} from "@t3tools/contracts/providerPolicy";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { sliceCodeUnits } from "@t3tools/shared/String";
import { T3_MCP_TOOL_NAMES } from "@t3tools/shared/t3McpToolPresentation";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  CURSOR_PROVIDER,
  CURSOR_TOOL_APPROVAL_UNAVAILABLE,
  type CursorToolApprovalHandler,
} from "./CursorAgentSdk.ts";
import { type CursorQuestionHandler, cursorQuestionFlow } from "./questions.ts";

export const T3_MCP_SERVER = "t3-code";

// The SDK decides one operation at a time and cannot remember an answer.
const APPROVAL_OPTIONS: ReadonlyArray<ProviderApprovalOption> = [
  { decision: "cancel", label: "Cancel" },
  { decision: "decline", label: "Decline" },
  { decision: "accept", label: "Approve" },
];

const APPROVED: ToolApprovalDecision = { kind: "approved" };

interface CursorApproval {
  readonly requestKind: ProviderRequestKind;
  readonly prompt: string;
  readonly reason?: string | undefined;
  readonly appName?: string | undefined;
}

// The SDK keeps no allowlist for T3. In a sandboxed run this stock reason means the command
// asks for more than the sandbox grants; without a sandbox every command carries it.
function shellReason(reason: string | undefined, sandboxed: boolean) {
  return reason
    ?.split(" • ")
    .flatMap((part) =>
      !part.startsWith("Not in allowlist: ")
        ? [part]
        : sandboxed
          ? ["Needs more access than the sandbox allows."]
          : [],
    )
    .join(" • ");
}

// A new file's `diff` is its whole content, and the card stores and draws what it gets.
const MAX_DIFF_LENGTH = 20_000;
// A large replacement lists every removed line before the added ones, so keep both ends.
const DIFF_TAIL_LENGTH = 5_000;

/** The diff, with its middle left out when it is too long, and how many characters that hid. */
function boundDiff(diff: string) {
  if (diff.length <= MAX_DIFF_LENGTH) return { text: diff, hidden: 0 };
  const head = sliceCodeUnits(diff, MAX_DIFF_LENGTH - DIFF_TAIL_LENGTH);
  const tail = diff.slice(-DIFF_TAIL_LENGTH).replace(/^[\uDC00-\uDFFF]/, "");
  const hidden = diff.length - head.length - tail.length;
  return {
    text: `${head}\n[${hidden.toLocaleString("en-US")} characters not shown]\n${tail}`,
    hidden,
  };
}

// The proposed change goes in the prompt: the card has no link to a file change item, and a
// subagent's items are not in this conversation.
function describeWrite(request: Extract<ToolApprovalRequest, { kind: "write" }>): CursorApproval {
  const target = `${request.isNewFile ? "create" : "edit"} ${request.path}`;
  const { text, hidden } = boundDiff(request.diff.trimEnd());
  return {
    requestKind: "file-change",
    prompt: text === "" ? target : `${target}\n\n${text}`,
    // Outside the scrolling text, so the cut is seen without scrolling to it.
    reason:
      hidden === 0
        ? request.reason
        : [
            request.reason,
            `This change is too long to show in full. ${hidden.toLocaleString("en-US")} characters in the middle are not shown.`,
          ]
            .filter(Boolean)
            .join(" • "),
  };
}

/** What the approval card shows; undefined for a kind this adapter does not know. */
function describeApproval(
  request: ToolApprovalRequest,
  { input, sandboxed }: ApprovalTurn,
): CursorApproval | undefined {
  switch (request.kind) {
    case "shell":
      return {
        requestKind: "command",
        prompt:
          request.workingDirectory && request.workingDirectory !== input.runtimePolicy.cwd
            ? `${request.command}\ncwd ${request.workingDirectory}`
            : request.command,
        reason: shellReason(request.reason, sandboxed),
      };
    case "write":
      return describeWrite(request);
    case "delete":
      return { requestKind: "file-change", prompt: `delete ${request.path}` };
    case "read":
      return { requestKind: "file-read", prompt: request.path, reason: request.reason };
    case "mcp":
      return {
        requestKind: "permission",
        prompt:
          Object.keys(request.args).length === 0
            ? request.toolName
            : `${request.toolName}\n${JSON.stringify(request.args, null, 2)}`,
        // The SDK's stock reason only repeats the tool's name.
        reason: request.reason === `MCP tool: ${request.toolName}` ? undefined : request.reason,
        appName: request.serverName,
      };
    default:
      return undefined;
  }
}

function toolApprovalDecision(
  decision: ProviderApprovalDecision,
  feedback: string | undefined,
): ToolApprovalDecision {
  switch (decision) {
    // Standing grants are not offered; a caller that sends one still agreed to this action.
    case "accept":
    case "acceptForSession":
    case "acceptAlways":
      return APPROVED;
    case "cancel":
      return { kind: "rejected", reason: "User cancelled tool execution.", interrupt: true };
    case "decline": {
      const said = feedback?.trim();
      return {
        kind: "rejected",
        reason: said
          ? `The user declined this tool call and said:\n${said}`
          : "User declined tool execution.",
      };
    }
  }
}

type TurnItemOf<Type> = Extract<OrchestrationV2TurnItem, { type: Type }>;

/** What one request shows the user. */
type RequestCard =
  | Pick<
      TurnItemOf<"approval_request">,
      "type" | "requestKind" | "prompt" | "reason" | "appName" | "options"
    >
  | Pick<TurnItemOf<"user_input_request">, "type" | "questions">;

function approvalCard(approval: CursorApproval): RequestCard {
  const reason = approval.reason?.trim();
  return {
    type: "approval_request",
    requestKind: approval.requestKind,
    prompt: approval.prompt,
    ...(reason ? { reason } : {}),
    ...(approval.appName ? { appName: approval.appName } : {}),
    options: APPROVAL_OPTIONS,
  };
}

type Response = ProviderAdapter.ProviderAdapterRuntimeRequestResponseInput;

interface PendingApproval {
  readonly owner: ApprovalOwner;
  readonly isQuestion: boolean;
  /** Undefined once withdrawn. */
  readonly answer: Deferred.Deferred<Response | undefined>;
  readonly withdraw: Effect.Effect<void>;
}

interface ApprovalOwner {
  open: boolean;
  readonly close: Effect.Effect<void>;
  onCancel: () => void;
}

interface ApprovalTurn {
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly sandboxed: boolean;
  /** Whether this run carries T3's own MCP server and its tools may run unasked. */
  readonly trustsT3Tools: boolean;
  readonly nextOrdinal: (key: string) => Effect.Effect<number>;
  /** The user cancelled the run from an approval. */
  readonly onCancel: () => void;
}

/** The approval requests and questions of one provider session, shown as T3 runtime requests. */
export function makeCursorApprovals(deps: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
  readonly emit: (event: ProviderAdapter.ProviderAdapterEvent) => Effect.Effect<void>;
}) {
  const { idAllocator, emit } = deps;
  const pending = new Map<RuntimeRequestId, PendingApproval>();

  const withdraw = (owns: (entry: PendingApproval) => boolean) =>
    Effect.suspend(() =>
      Effect.forEach([...pending.values()].filter(owns), (entry) => entry.withdraw, {
        discard: true,
      }),
    );

  // Untraced: waits on a person, often for minutes.
  const ask = Effect.fnUntraced(function* (
    owner: ApprovalOwner,
    turn: ApprovalTurn,
    card: RequestCard,
  ) {
    const { input, providerTurnId } = turn;
    const isQuestion = card.type === "user_input_request";
    const requestId = yield* idAllocator.allocate
      .runtimeRequest({ driver: CURSOR_PROVIDER, providerTurnId })
      .pipe(Effect.orDie);
    const ordinal = yield* turn.nextOrdinal(`approval:${requestId}`);
    const now = yield* DateTime.now;
    const shared = {
      threadId: input.threadId,
      runId: input.runId,
      providerThreadId: input.providerThread.id,
      providerTurnId,
      nativeItemRef: null,
      startedAt: now,
      completedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      ...shared,
      id: idAllocator.derive.approvalNode({ requestId }),
      parentNodeId: input.rootNodeId,
      rootNodeId: input.rootNodeId,
      kind: card.type,
      status: "waiting",
      countsForRun: false,
      runtimeRequestId: requestId,
      checkpointScopeId: null,
    };
    const turnItem: OrchestrationV2TurnItem = {
      ...shared,
      id: idAllocator.derive.approvalTurnItem({ requestId }),
      nodeId: node.id,
      parentItemId: null,
      ordinal,
      status: "waiting",
      title: null,
      updatedAt: now,
      ...card,
      requestId,
    };
    const runtimeRequest: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId: node.id,
      providerTurnId,
      nativeRequestRef: null,
      kind: isQuestion ? "user_input" : card.requestKind,
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: deps.providerSessionId,
        ...(isQuestion ? {} : { supportsFeedback: true }),
      },
      createdAt: now,
      resolvedAt: null,
    };
    const publish = (
      published: OrchestrationV2RuntimeRequest,
      publishedNode: OrchestrationV2ExecutionNode,
      publishedItem: OrchestrationV2TurnItem,
    ) =>
      emit({ type: "node.updated", driver: CURSOR_PROVIDER, node: publishedNode }).pipe(
        Effect.andThen(
          emit({ type: "turn_item.updated", driver: CURSOR_PROVIDER, turnItem: publishedItem }),
        ),
        Effect.andThen(
          emit({
            type: "runtime_request.updated",
            driver: CURSOR_PROVIDER,
            runtimeRequest: published,
          }),
        ),
      );

    const answer = Deferred.makeUnsafe<Response | undefined>();
    // An answered request is already gone: the server records the user's answer itself.
    const close = Effect.suspend(() => {
      if (!pending.delete(requestId)) return Effect.void;
      Deferred.doneUnsafe(answer, Exit.succeed(undefined));
      return Effect.flatMap(DateTime.now, (closedAt) =>
        publish(
          { ...runtimeRequest, status: "cancelled", resolvedAt: closedAt },
          { ...node, status: "cancelled", completedAt: closedAt },
          { ...turnItem, status: "cancelled", completedAt: closedAt, updatedAt: closedAt },
        ),
      );
    }).pipe(Effect.uninterruptible);

    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        if (!owner.open) return Effect.undefined;
        pending.set(requestId, { owner, isQuestion, answer, withdraw: close });
        return publish(runtimeRequest, node, turnItem).pipe(
          Effect.andThen(restore(Deferred.await(answer))),
          Effect.ensuring(close),
        );
      }),
    );
  });

  return {
    /**
     * The approvals of one run. Create it before the send: a resumed run can ask at once, and
     * its requests wait for `open`.
     */
    forTurn: () => {
      const opened = Deferred.makeUnsafe<ApprovalTurn | undefined>();
      const owner: ApprovalOwner = {
        open: true,
        onCancel: () => {},
        close: Effect.suspend(() => {
          owner.open = false;
          Deferred.doneUnsafe(opened, Exit.succeed(undefined));
          return withdraw((entry) => entry.owner === owner);
        }),
      };
      const decide: CursorToolApprovalHandler = (request) =>
        Deferred.await(opened).pipe(
          Effect.flatMap((turn) => {
            if (turn === undefined || !owner.open) {
              return Effect.succeed(CURSOR_TOOL_APPROVAL_UNAVAILABLE);
            }
            const { approvalPolicy, sandboxPolicy } = turn.input.runtimePolicy;
            // T3's MCP server enforces the thread's limits itself, so its tools run unasked as
            // they do for Claude. The SDK also reports resource fetches under this server name.
            if (
              request.kind === "mcp" &&
              turn.trustsT3Tools &&
              request.serverName === T3_MCP_SERVER &&
              T3_MCP_TOOL_NAMES.has(request.toolName) &&
              approvalPolicy === undefined &&
              sandboxPolicy === undefined
            ) {
              return Effect.succeed(APPROVED);
            }
            const approval = describeApproval(request, turn);
            if (approval === undefined) {
              return Effect.succeed<ToolApprovalDecision>({
                kind: "rejected",
                reason: "T3 Code cannot ask for approval of this kind of action.",
              });
            }
            return ask(owner, turn, approvalCard(approval)).pipe(
              Effect.map((response) =>
                response?.decision === undefined
                  ? CURSOR_TOOL_APPROVAL_UNAVAILABLE
                  : toolApprovalDecision(response.decision, response.feedback),
              ),
            );
          }),
        );
      const askQuestions: CursorQuestionHandler = (request) =>
        Deferred.await(opened).pipe(
          Effect.flatMap((turn) =>
            cursorQuestionFlow(request, (questions) =>
              turn === undefined || !owner.open
                ? Effect.undefined
                : ask(owner, turn, { type: "user_input_request", questions }),
            ),
          ),
        );
      return {
        decide,
        askQuestions,
        open: (turn: ApprovalTurn) =>
          Effect.suspend(() => {
            owner.onCancel = turn.onCancel;
            return Deferred.succeed(opened, turn);
          }).pipe(Effect.asVoid),
        /** Withdraws every open request of this run and refuses later ones. */
        close: owner.close,
      };
    },
    respond: Effect.fn("CursorApprovals.respond")(function* (response: Response) {
      const { requestId, decision } = response;
      const entry = pending.get(requestId);
      if (entry === undefined || (decision === undefined && !entry.isQuestion)) {
        return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
          driver: CURSOR_PROVIDER,
          requestId,
          cause: new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CURSOR_PROVIDER,
            detail:
              entry === undefined
                ? `No pending Grok Build runtime request ${requestId}`
                : `Grok Build runtime request ${requestId} requires an approval decision`,
          }),
        });
      }
      pending.delete(requestId);
      if (decision === "cancel" && !entry.isQuestion) {
        entry.owner.onCancel();
        yield* entry.owner.close;
      }
      yield* Deferred.succeed(entry.answer, response);
    }, Effect.uninterruptible),
  };
}
