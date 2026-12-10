import * as Effect from "effect/Effect";
import * as ComputerUse from "../../../computerUse/ComputerUse.ts";
import { ComputerUseError } from "../../../computerUse/protocol.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ComputerContentToolkit, ComputerToolkit } from "./tools.ts";

// External OAuth callers have no thread and cannot reach the host computer.
// Parts are URI-encoded because thread ids such as "mcp:<uuid>" contain colons.
const caller = McpInvocationContext.requireMcpCapability("computer").pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "computer use")),
  Effect.map((scope) =>
    [
      scope.environmentId,
      scope.thread.threadId,
      scope.thread.providerInstanceId,
      scope.thread.providerSessionId,
    ]
      .map(encodeURIComponent)
      .join(":"),
  ),
  Effect.mapError(() => new ComputerUseError({ code: "disabled" })),
);

// ComputerUse checks the live computer-use settings before every operation and batch step.
export const layer = McpToolAccess.toLayer(ComputerToolkit, {
  computer_status: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      yield* caller;
      return yield* (yield* ComputerUse.ComputerUse).status;
    }),
  ),
});

export const layerContent = McpToolAccess.toLayer(ComputerContentToolkit, {
  computer_snapshot: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const id = yield* caller;
      return yield* (yield* ComputerUse.ComputerUse).snapshot(id, {
        ...input,
        includeImage: input.includeImage ?? false,
      });
    }),
  ),
  computer_action: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const id = yield* caller;
      return yield* (yield* ComputerUse.ComputerUse).act(id, input);
    }),
  ),
  computer_open: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const id = yield* caller;
      return yield* (yield* ComputerUse.ComputerUse).open(id, {
        app: input.app,
        activate: input.activate ?? false,
      });
    }),
  ),
});
