import { CommandId } from "@t3tools/contracts/baseSchemas";
import {
  BrokerSandboxError,
  type BrokerSandboxStartConversationInput,
  type BrokerSandboxStartConversationResult,
} from "@t3tools/contracts/brokerSandbox";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BrokerSandboxes from "./BrokerSandboxes.ts";

export class SandboxConversations extends Context.Service<
  SandboxConversations,
  {
    readonly start: (
      input: BrokerSandboxStartConversationInput,
    ) => Effect.Effect<BrokerSandboxStartConversationResult, BrokerSandboxError>;
  }
>()("t3/workspace/SandboxConversations") {}

const make = Effect.gen(function* () {
  const sandboxes = yield* BrokerSandboxes.BrokerSandboxes;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const start = Effect.fn("SandboxConversations.start")(function* (
    input: BrokerSandboxStartConversationInput,
  ) {
    const configured = sandboxes.conversationConfiguration;
    if (configured === undefined)
      return yield* new BrokerSandboxError({ category: "configuration" });
    if (
      settings.managedPolicy?.limits?.maxRuntimeMode !== undefined &&
      settings.managedPolicy.limits.maxRuntimeMode !== "full-access"
    )
      return yield* new BrokerSandboxError({ category: "unsupported-mode" });
    const project = yield* projects
      .get(configured.projectId)
      .pipe(
        Effect.mapError((cause) => new BrokerSandboxError({ category: "configuration", cause })),
      );
    if (Option.isNone(project) || project.value.deletedAt !== null)
      return yield* new BrokerSandboxError({ category: "configuration" });
    const binding = yield* sandboxes.prepareConversation({
      ...input,
      controlRoot: project.value.workspaceRoot,
    });
    const existing = yield* threads
      .getThreadShell(binding.threadId)
      .pipe(Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })));
    if (existing?.deletedAt != null)
      return yield* new BrokerSandboxError({ category: "not-found" });
    if (existing === null) {
      yield* threads
        .dispatch({
          type: "thread.create",
          commandId: CommandId.make(`sandbox-conversation:${binding.requestId}`),
          threadId: binding.threadId,
          projectId: binding.projectId,
          title: "Sandbox conversation",
          modelSelection: configured.modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(
          Effect.mapError((cause) => new BrokerSandboxError({ category: "unavailable", cause })),
        );
    }
    return { threadId: binding.threadId, projectId: binding.projectId };
  });
  return SandboxConversations.of({ start });
});

export const layer = Layer.effect(SandboxConversations, make);
