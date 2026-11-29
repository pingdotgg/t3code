import {
  CLOUD_FORKS_ENVIRONMENT_ID,
  FleetInvokeInput,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as FleetBroker from "../../../home/FleetBroker.ts";
import * as FleetService from "../../../home/FleetServiceTag.ts";
import * as HomeService from "../../../home/HomeService.ts";
import * as WorktreeForks from "../../../home/WorktreeForks.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  CHANGES_STATE,
  callerHasFleetReach,
  callerIsHome,
  readHomeChangeCaller,
  runAsHome,
  viaFleet,
} from "../../homeRouting.ts";
import { assertFullAccess, type Caller, readCaller, unavailable } from "../../threadAccess.ts";
import { HomeToolkit } from "./tools.ts";

/**
 * Runs a fork call across a brief loss of this cloud machine's host. Every fork call is safe to
 * repeat: the same run joins its batch, and a cancel changes nothing the second time.
 */
const acrossHostReconnect = Effect.fn("HomeToolkit.acrossHostReconnect")(
  function* <A, R>(call: Effect.Effect<A, OrchestratorMcpFailure, R>) {
    if (!(yield* HomeService.HomeService).available) yield* FleetBroker.awaitHostReconnect;
    return yield* call;
  },
  Effect.retry({ while: FleetBroker.isRelayLoss, times: 2 }),
);

/** The thread a self-hosted server's fork batches belong to: the caller's own. */
const callingThread = Effect.fn("HomeToolkit.callingThread")(function* <E, R>(
  caller: Effect.Effect<Caller, E, R>,
) {
  const { scope } = yield* caller;
  if (scope.thread === undefined)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Fork batches belong to a thread; call this from one.",
    });
  return scope.thread.threadId;
});

const decodeInvoke = Schema.decodeUnknownEffect(FleetInvokeInput);

const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

export const layer = McpToolAccess.toLayer(HomeToolkit, {
  // The calling server's Home already passed its own checks; this side checks only the link.
  t3_fleet_invoke: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const context = yield* readCaller();
        const client = context.scope.client;
        if (client?.linked !== true || client.access !== "full-access")
          return yield* denied("Only another environment's full-access link can run Home's calls.");
        const invoke = yield* decodeInvoke(input).pipe(
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "This is not a Home call this version can run.",
              }),
          ),
        );
        const { request } = invoke;
        if (CHANGES_STATE[request.op])
          yield* assertFullAccess(context, "Home makes changes only in full-access/default mode.");
        if (request.op.startsWith("forks."))
          return yield* denied("Fork jobs are not offered over a link.");
        if (request.op === "requests.respond" && request.input.decision !== undefined)
          return yield* denied(
            "Approvals cannot be answered over a link. Answer it in the thread on its own machine.",
          );
        return { result: yield* (yield* FleetService.FleetService).execute(invoke) };
      }),
    { linkedCallers: "allowed" },
  ),

  t3_environment_list: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const { scope } = yield* readCaller();
      const environment = yield* ServerEnvironment.ServerEnvironment;
      const descriptor = yield* environment.getDescriptor;
      const current = {
        environmentId: scope.environmentId,
        label: descriptor.label,
        connected: true,
        current: true,
      };
      if (!(yield* callerHasFleetReach())) {
        return {
          currentEnvironmentId: scope.environmentId,
          relayConnected: false,
          environments: [current],
        };
      }
      const reach = yield* (yield* FleetBroker.FleetBroker).reach;
      return {
        currentEnvironmentId: scope.environmentId,
        relayConnected: reach.hostConnected,
        environments: [
          current,
          ...reach.environments
            .filter((candidate) => candidate.environmentId !== scope.environmentId)
            .map((candidate) => ({ ...candidate, current: false })),
        ],
      };
    }),
  ),

  t3_thread_watch: viaFleet(
    McpToolAccess.writes((input) =>
      Effect.gen(function* () {
        if (!(yield* callerIsHome()))
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only Home can watch threads.",
          });
        const { scope } = yield* readHomeChangeCaller();
        const homeThreadId = scope.thread?.threadId;
        if (homeThreadId === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only Home can watch threads.",
          });
        const home = yield* HomeService.HomeService;
        const environmentId = input.environmentId ?? scope.environmentId;
        const { threadId } = input;
        if ((input.action === "watch" || input.action === "unwatch") && threadId === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `${input.action} needs threadId.`,
          });
        const next = yield* home
          .updateWatches(homeThreadId, (current) => {
            switch (input.action) {
              case "watch_all":
                return { ...current, watchAll: true };
              case "unwatch_all":
                return { ...current, watchAll: false };
              case "watch":
                return HomeService.addWatch(current, {
                  environmentId,
                  threadId: threadId!,
                  reason: "requested",
                });
              case "unwatch":
                return HomeService.removeWatch(current, { environmentId, threadId: threadId! });
            }
          })
          .pipe(Effect.mapError(unavailable));
        return { watchAll: next.watchAll, watches: next.watches };
      }),
    ),
  ),

  t3_fork_run: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const forks = yield* WorktreeForks.WorktreeForks;
      if (!forks.enabled)
        return yield* acrossHostReconnect(
          runAsHome(CLOUD_FORKS_ENVIRONMENT_ID, "forks.run", input),
        );
      return yield* forks.run(yield* callingThread(readHomeChangeCaller()), input);
    }),
  ),

  t3_fork_status: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const forks = yield* WorktreeForks.WorktreeForks;
      if (!forks.enabled)
        return yield* acrossHostReconnect(
          runAsHome(CLOUD_FORKS_ENVIRONMENT_ID, "forks.status", input),
        );
      return yield* forks.status(yield* callingThread(readCaller()), input);
    }),
  ),

  t3_fork_cancel: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const forks = yield* WorktreeForks.WorktreeForks;
      if (!forks.enabled)
        return yield* acrossHostReconnect(
          runAsHome(CLOUD_FORKS_ENVIRONMENT_ID, "forks.cancel", input),
        );
      return yield* forks.cancel(yield* callingThread(readCaller()), input);
    }),
  ),
});
