import {
  BotNotImplementedError,
  OrchestratorMcpFailure,
  REFRESH_BOTS_MCP_TOOL,
  type RefreshBotsRequest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { BotDatabase } from "../../../bots/BotDatabase.ts";
import * as TopicBusLive from "../../../bots/bus/TopicBus.ts";
import * as BotServices from "../../../bots/contract/services.ts";
import * as Desk from "../../../bots/desk/BuiltInDesk.ts";
import { listInbox } from "../../../bots/desk/inbox.ts";
import * as BotProbe from "../../../bots/run/BotProbe.ts";
import type { ManagedProjectFolders } from "../../../project/ManagedProjectFolders.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { BotsToolkit } from "./tools.ts";

const unavailable = (_request: RefreshBotsRequest) => Effect.fail(BotNotImplementedError.stub);

const jsonResult = Schema.decodeUnknownEffect(Schema.Json);

const result = (value: unknown) =>
  jsonResult(value).pipe(
    Effect.orDie,
    Effect.map((result) => ({ result })),
  );

const missingRun = () =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: "The Bot Run was not found." });

const dispatchWrite = Effect.fn("mcp.refreshBots.dispatchWrite")(function* (
  request: RefreshBotsRequest,
) {
  if (request.action !== "emit") return yield* unavailable(request);

  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bus = yield* BotServices.TopicBus;
  const source = yield* TopicBusLive.resolveEmitSource({
    ...request,
    ...(scope.thread === undefined ? {} : { callerThreadId: scope.thread.threadId }),
  }).pipe(
    Effect.catchTags({
      BotRunNotFoundError: missingRun,
    }),
  );
  const receipt = yield* bus.emit(source, request).pipe(
    Effect.catchTags({
      TopicNotAllowedError: () =>
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This source cannot emit to the topic.",
        }),
      PayloadInvalidError: (error) =>
        new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
      BotRunEndedError: (error) =>
        new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
    }),
  );
  return { result: yield* jsonResult(receipt).pipe(Effect.orDie) };
});

const runReceipt = Effect.fn("mcp.refreshBots.runReceipt")(function* (request: RefreshBotsRequest) {
  if (request.action !== "runStart" && request.action !== "runFinish") {
    return yield* unavailable(request);
  }
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const source = yield* TopicBusLive.resolveEmitSource({
    ...(request.runId === undefined ? {} : { runId: request.runId }),
    ...(thread === undefined ? {} : { callerThreadId: thread.threadId }),
  }).pipe(Effect.catchTags({ BotRunNotFoundError: missingRun }));
  if (source.kind !== "bot_run") return yield* missingRun();
  const runs = yield* BotServices.BotRunService;
  const id = source.botRunId;
  const receipt =
    request.action === "runStart"
      ? runs.start(id)
      : runs.finish(id, request.summary).pipe(Effect.as({}));
  return yield* receipt.pipe(
    Effect.catchTags({
      BotRunNotFoundError: missingRun,
      BotRunEndedError: (error) =>
        new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
    }),
    Effect.flatMap(result),
  );
});

const trigger = Effect.fn("mcp.refreshBots.trigger")(function* (request: RefreshBotsRequest) {
  if (request.action !== "trigger") return yield* unavailable(request);
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const runs = yield* BotServices.BotRunService;
  return yield* runs
    .trigger(
      request.botId,
      thread === undefined
        ? { kind: "manual", by: "user" }
        : { kind: "agent", threadId: thread.threadId },
      request.input,
    )
    .pipe(
      Effect.catchTags({
        BotNotFoundError: () =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The Bot was not found.",
          }),
        BotBusyError: (error) =>
          new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
      }),
      Effect.flatMap(result),
    );
});

const setScheduleEnabled = Effect.fn("mcp.refreshBots.setScheduleEnabled")(function* (
  request: Extract<RefreshBotsRequest, { action: "setScheduleEnabled" }>,
) {
  const registry = yield* BotServices.BotRegistry;
  return yield* registry
    .setScheduleEnabled(request.botId, request.scheduleId, request.enabled)
    .pipe(
      Effect.catchTags({
        BotNotFoundError: () =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The Bot was not found.",
          }),
        BotValidationError: (error) =>
          new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
      }),
      Effect.flatMap(result),
    );
});

export const layer = McpToolAccess.toLayer(
  BotsToolkit,
  Effect.gen(function* () {
    const services = yield* Effect.context<
      | BotServices.BotRegistry
      | BotServices.BotRunService
      | BotServices.TopicBus
      | BotDatabase
      | ManagedProjectFolders
      | FileSystem.FileSystem
      | Path.Path
    >();
    const list = (request: RefreshBotsRequest) => {
      switch (request.action) {
        case "list":
          return BotServices.BotRegistry.use((registry) =>
            registry.list().pipe(Effect.flatMap(result)),
          ).pipe(Effect.provide(services));
        case "listActivity":
          return Desk.make.pipe(
            Effect.flatMap((desk) =>
              desk.listActivity(request.filter, {
                ...request.page,
                limit: Math.min(100, request.page.limit),
              }),
            ),
            Effect.flatMap(result),
            Effect.provide(services),
          );
        case "listInbox":
          return listInbox(request.state, request.page).pipe(
            Effect.flatMap(result),
            Effect.provide(services),
          );
        default:
          return unavailable(request);
      }
    };
    return {
      [REFRESH_BOTS_MCP_TOOL]: McpToolAccess.either(
        ({ action }) => action === "list" || action === "listActivity" || action === "listInbox",
        McpToolAccess.reads(list),
        McpToolAccess.either(
          ({ action }) => action === "emit" || action === "runStart" || action === "runFinish",
          McpToolAccess.writes((request: RefreshBotsRequest) =>
            request.action === "emit"
              ? dispatchWrite(request).pipe(Effect.provide(services))
              : runReceipt(request).pipe(Effect.provide(services)),
          ),
          McpToolAccess.writesOwnerWork("operate Refresh Bots", (request) => {
            switch (request.action) {
              case "probe":
                return BotProbe.run(request.timeoutMinutes).pipe(
                  Effect.flatMap(result),
                  Effect.provide(services),
                );
              case "setScheduleEnabled":
                return setScheduleEnabled(request).pipe(Effect.provide(services));
              default:
                return trigger(request).pipe(Effect.provide(services));
            }
          }),
        ),
      ),
    };
  }),
);
