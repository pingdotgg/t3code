import {
  CommandId,
  KinOrgId,
  MessageId,
  ModelSelection,
  type OrchestrationV2RuntimeRequestJson,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { parseCliArgs } from "@t3tools/shared/cliArgs";

import { deriveProviderInstanceConfigMap } from "../../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { withArticle } from "../article.ts";
import { bootstrapKinProject } from "../lead/leadProject.ts";
import { activityAt, waitWhileActive } from "../lead/runSilence.ts";
import { permissionFlag, threadPrefix } from "./DreamIsolation.ts";
import { isDreamDriver } from "./dreamModel.ts";

export { threadPrefix } from "./DreamIsolation.ts";

export class DreamSessionError extends Schema.TaggedError<DreamSessionError>()(
  "DreamSessionError",
  { orgId: KinOrgId, cause: Schema.Defect() },
) {}

/** The dream's provider instance cannot be confined to the checkout, so the dream never starts. */
export class DreamRefused extends Schema.TaggedError<DreamRefused>()("DreamRefused", {
  orgId: KinOrgId,
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

export interface DreamTurn {
  readonly orgId: KinOrgId;
  readonly dreamId: string;
  readonly turn: "extract" | "resolve";
  readonly workspaceRoot: string;
  readonly model: ModelSelection;
  readonly text: string;
}

/**
 * One provider turn in the dream checkout. The Kin MCP registry refuses its thread on every endpoint.
 * The material is untrusted, so the turn may only edit its checkout; it declines every other request.
 * Only Claude runs dreams: DreamIsolation strips its config, tools and MCP. Codex's shell sandbox
 * still reads outside the checkout, and no per-thread option removes it.
 */
export class DreamSession extends Context.Service<
  DreamSession,
  {
    readonly run: (
      turn: DreamTurn,
    ) => Effect.Effect<
      { readonly threadId: ThreadId; readonly status: "completed" | "failed" | "timed_out" },
      DreamSessionError | DreamRefused
    >;
  }
>()("t3/kin/dreaming/DreamSession") {}

export const dreamThreadId = (dreamId: string, turn: DreamTurn["turn"]) =>
  ThreadId.make(`${threadPrefix}${dreamId}:${turn}`);

const isRefused = Schema.is(DreamRefused);

export const layer = Layer.effect(
  DreamSession,
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const launch = yield* ThreadLaunchService.ThreadLaunchService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const refusal = Effect.fn("DreamSession.refusal")(function* (turn: DreamTurn) {
      const { instanceId } = turn.model;
      const entry = deriveProviderInstanceConfigMap(yield* settings.getSettings)[instanceId];
      if (entry === undefined || !isDreamDriver(entry.driver))
        return `Dreams run only on Claude, and ${instanceId} is ${entry === undefined ? "not a configured provider" : `${withArticle(entry.driver)} instance`}.`;
      const config: { readonly launchArgs?: unknown } = entry.config ?? {};
      const flags = Object.keys(
        parseCliArgs(typeof config.launchArgs === "string" ? config.launchArgs : "").flags,
      ).filter((flag) => permissionFlag.test(flag));
      return flags.length === 0
        ? undefined
        : `Dreams refuse ${instanceId}: its launch arguments set ${flags.map((flag) => `--${flag}`).join(", ")}, which would let a dream approve its own tools.`;
    });
    const run = Effect.fn("DreamSession.run")(
      function* (turn: DreamTurn) {
        const refused = yield* refusal(turn);
        if (refused !== undefined)
          return yield* new DreamRefused({ orgId: turn.orgId, reason: refused });
        const key = `${turn.dreamId}:${turn.turn}`;
        const bootstrap = (suffix: string) =>
          bootstrapKinProject(projects, {
            commandId: CommandId.make(`kin-dream-project:${turn.orgId}${suffix}`),
            projectId: ProjectId.make(`kin-dream:${turn.orgId}${suffix}`),
            workspaceRoot: turn.workspaceRoot,
            title: `Avalon Flow dreams · ${turn.orgId}`,
          });
        const shared = (yield* bootstrap("")).project;
        // Someone deleted the org's dream project; its id and command now replay the deletion.
        const bootstrapped =
          shared.deletedAt === null ? shared : (yield* bootstrap(`:${turn.dreamId}`)).project;
        // The org has one dream project, made by the first dream; each dream's turns run in its
        // own folder, and the earlier folder is gone by now.
        const project =
          bootstrapped.workspaceRoot === turn.workspaceRoot
            ? bootstrapped
            : yield* projects.update({
                commandId: CommandId.make(`kin-dream-project-root:${key}`),
                projectId: bootstrapped.id,
                workspaceRoot: turn.workspaceRoot,
              });
        const threadId = dreamThreadId(turn.dreamId, turn.turn);
        const messageId = MessageId.make(`kin-dream-msg:${key}`);
        const sent = yield* launch.launch({
          commandId: CommandId.make(`kin-dream:${key}`),
          threadId,
          projectId: project.id,
          title: `Dream ${turn.turn}`,
          modelSelection: turn.model,
          runtimeMode: "auto-accept-edits",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          initialMessage: { messageId, text: turn.text, attachments: [] },
          createdBy: "system",
          creationSource: "server",
        });
        const started = sent.projection.runs.findLast((entry) => entry.userMessageId === messageId);
        if (started === undefined) return yield* Effect.die("Dream turn started no run");
        const runId = started.id;
        const interrupt = (reason: string) =>
          threads
            .interruptThread({
              projectId: project.id,
              threadId,
              runId,
              commandId: CommandId.make(`kin-dream-${reason}:${key}`),
            })
            .pipe(Effect.ignore);
        // An unanswered request would hold the turn until its timeout, so the run ends instead.
        // Interrupt before logging: the warning means the run has already ended.
        const decline = Effect.fn("DreamSession.decline")(function* (
          request: OrchestrationV2RuntimeRequestJson,
        ) {
          yield* threads
            .dispatch({
              type: "runtime-request.respond",
              commandId: CommandId.make(`kin-dream-decline:${request.id}`),
              threadId,
              requestId: request.id,
              decision: "decline",
            })
            .pipe(
              Effect.catchCause((cause) =>
                interrupt("undeclined").pipe(
                  Effect.andThen(
                    Effect.logWarning("Kin dream could not decline a request", {
                      threadId,
                      cause,
                    }),
                  ),
                ),
              ),
            );
        });
        // One watch of the dream's thread declines its requests and hears it work.
        let lastActivity = yield* Clock.currentTimeMillis;
        const watch = threads.streamStoredEventsFrom({ threadId }).pipe(
          Stream.runForEach(({ event }) => {
            const at = activityAt(event);
            if (at !== undefined) lastActivity = Math.max(lastActivity, at);
            return event.type === "runtime-request.updated" && event.payload.status === "pending"
              ? decline(event.payload)
              : Effect.void;
          }),
          Effect.catchCause((cause) =>
            interrupt("unwatched").pipe(
              Effect.andThen(
                Effect.logError("Kin dream request watch failed", { threadId, cause }),
              ),
            ),
          ),
          Effect.andThen(Effect.never),
        );
        const result = yield* Effect.raceFirst(
          waitWhileActive(
            threads,
            { projectId: project.id, threadId, runId },
            () => lastActivity,
            Effect.void,
          ),
          watch,
        ).pipe(Effect.onInterrupt(() => interrupt("cancel")));
        if (result.timedOut) {
          yield* interrupt("timeout");
          return { threadId, status: "timed_out" as const };
        }
        const status = result.run?.status === "completed" ? "completed" : "failed";
        if (status === "completed")
          yield* threads
            .settleThread({
              threadId,
              commandId: CommandId.make(`kin-dream-settle:${key}`),
              byOwnAgent: true,
            })
            .pipe(Effect.ignore);
        return { threadId, status } as const;
      },
      (effect, turn) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isRefused(cause) ? cause : new DreamSessionError({ orgId: turn.orgId, cause }),
          ),
        ),
    );
    return DreamSession.of({ run });
  }),
);
