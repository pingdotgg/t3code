import {
  CommandId,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2DomainEvent,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export const TURN_CHECK_MAX_RETRIES = 2;
export const TURN_CHECK_OUTPUT_LINES = 60;
const TURN_CHECK_TIMEOUT = "15 minutes";
export const TURN_CHECK_MESSAGE_PREFIX = "turn-check:";

type CheckableThread = Pick<
  OrchestrationV2AppThread,
  "archivedAt" | "deletedAt" | "settledOverride" | "lineage" | "workflowRun"
>;

/** Only a top-level thread the user is still working in gets a check after a turn. */
export function turnCheckApplies(
  run: Pick<OrchestrationV2Run, "status">,
  thread: CheckableThread,
  otherRunsActive: boolean,
): boolean {
  return (
    run.status === "completed" &&
    !otherRunsActive &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.settledOverride !== "settled" &&
    thread.lineage.relationshipToParent === null &&
    thread.lineage.sideChat !== true &&
    thread.lineage.workflowStep !== true &&
    thread.workflowRun === undefined
  );
}

export type TurnCheckAction =
  | { readonly type: "reset" }
  | { readonly type: "ignore" }
  | { readonly type: "report"; readonly failures: number };

/** `failures` counts the failure reports already sent to the agent since the user last spoke. */
export function turnCheckAction(input: {
  readonly exitCode: number | null;
  readonly skipped?: true | undefined;
  readonly failures: number;
}): TurnCheckAction {
  if (input.skipped === true || input.exitCode === null) return { type: "ignore" };
  if (input.exitCode === 0) return { type: "reset" };
  return input.failures < TURN_CHECK_MAX_RETRIES
    ? { type: "report", failures: input.failures + 1 }
    : { type: "ignore" };
}

export function turnCheckMessage(input: {
  readonly name: string;
  readonly command: string;
  readonly exitCode: number;
  readonly lines: ReadonlyArray<string>;
}): string {
  return `The done check "${input.name}" (\`${input.command}\`) failed with exit code ${input.exitCode} after your last turn. Last output:\n\`\`\`\n${input.lines.join("\n")}\n\`\`\`\nFix the cause, then end your turn.`;
}

export class TurnCheckReactor extends Context.Service<
  TurnCheckReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/TurnCheckReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const scripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;

  // shortcut: in memory, so a server restart resets the cap; persist if restarts matter.
  const failures = new Map<ThreadId, number>();
  const checkedRuns = new Map<ThreadId, RunId>();

  const check = Effect.fn("TurnCheckReactor.check")(function* (run: OrchestrationV2Run) {
    const threadId = run.threadId;
    if (checkedRuns.get(threadId) === run.id) return;
    // A run our own report started continues the cap; any other run is the user's turn.
    if (!run.userMessageId.startsWith(TURN_CHECK_MESSAGE_PREFIX)) failures.delete(threadId);
    const thread = yield* projections.getThread(threadId);
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
    // A queued follow-up turn will be checked when it finishes.
    const otherRunsActive = runs.some(
      (other) =>
        other.id !== run.id &&
        ["preparing", "queued", "starting", "running", "waiting"].includes(other.status),
    );
    if (!turnCheckApplies(run, thread, otherRunsActive)) return;
    checkedRuns.set(threadId, run.id);
    const project = Option.getOrUndefined(yield* projectStore.getShell(thread.projectId));
    if (project === undefined) return;

    const lines: string[] = [];
    const started = yield* scripts.runForThread({
      threadId,
      projectId: thread.projectId,
      worktreePath: thread.worktreePath ?? project.workspaceRoot,
      trigger: "check",
      observeCompletion: {
        onOutputLine: (line) =>
          Effect.sync(() => {
            // PowerShell echoes the completion wrapper's continuation lines with a ">> " prompt.
            if (line.startsWith(">> ")) return;
            lines.push(line);
            if (lines.length > TURN_CHECK_OUTPUT_LINES) lines.shift();
          }),
      },
    });
    if (started.status !== "started" || started.completion === undefined) return;
    const completion = Option.getOrUndefined(
      yield* started.completion.pipe(Effect.timeoutOption(TURN_CHECK_TIMEOUT)),
    );
    if (completion === undefined) return;
    const action = turnCheckAction({
      exitCode: completion.exitCode,
      skipped: completion.skipped,
      failures: failures.get(threadId) ?? 0,
    });
    if (action.type === "reset") failures.delete(threadId);
    if (action.type !== "report" || completion.exitCode === null) return;
    failures.set(threadId, action.failures);
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:${TURN_CHECK_MESSAGE_PREFIX}${run.id}`),
      threadId,
      messageId: MessageId.make(`${TURN_CHECK_MESSAGE_PREFIX}${run.id}`),
      text: turnCheckMessage({
        name: started.scriptName,
        command: started.scriptCommand,
        exitCode: completion.exitCode,
        lines,
      }),
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const handle: TurnCheckReactor["Service"]["handle"] = (event) =>
    event.type === "run.updated" && event.payload.status === "completed"
      ? check(event.payload).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("running the done check failed", {
              threadId: event.threadId,
              cause,
            }),
          ),
        )
      : Effect.void;

  const start: TurnCheckReactor["Service"]["start"] = Effect.fn("TurnCheckReactor.start")(
    function* () {
      const perThread = yield* KeyedLock.makeRunner<ThreadId>();
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          event.type === "run.updated" && event.payload.status === "completed"
            ? perThread.run(event.threadId, handle(event))
            : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("done check event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return { start, handle } satisfies TurnCheckReactor["Service"];
});

export const layer = Layer.effect(TurnCheckReactor, make);
