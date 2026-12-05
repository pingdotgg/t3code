import {
  CommandId,
  ProviderInstanceId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import {
  matchComposerDelegatedSkillMentions,
  selectedSkillMentions,
} from "@t3tools/shared/composerTrigger";
import {
  isDelegatableProviderSkill,
  supportsProviderSkillDelegation,
} from "@t3tools/shared/inlineSkills";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { resolveRuntimeMode } from "../mcp/delegatedTaskModes.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { dispatchDelegatedTask } from "./ThreadMessageIntake.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

class ProviderSkillDelegationError extends Schema.TaggedError<ProviderSkillDelegationError>()(
  "ProviderSkillDelegationError",
  { message: Schema.String },
) {}

export const delegateSelectedSkills = Effect.fn("ProviderSkillDelegation.delegateSelectedSkills")(
  function* (input: {
    readonly thread: Pick<
      OrchestrationV2AppThread,
      "id" | "projectId" | "worktreePath" | "runtimeMode" | "interactionMode"
    >;
    readonly run: Pick<OrchestrationV2Run, "id" | "rootNodeId">;
    readonly message: Parameters<typeof selectedSkillMentions>[0] &
      Pick<OrchestrationV2ConversationMessage, "attachments">;
    readonly text: string;
  }) {
    const mentions = selectedSkillMentions(input.message);
    if (mentions.length === 0 || input.run.rootNodeId === null) return input.text;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const projects = yield* ProjectService.ProjectService;
    const { thread, run } = input;
    const rootNodeId = input.run.rootNodeId;
    const cwd =
      thread.worktreePath ??
      Option.getOrUndefined(yield* projects.getById(thread.projectId, { includeDeleted: true }))
        ?.workspaceRoot;
    const scanCwd = cwd === undefined ? undefined : yield* projects.workspaceScanDirectory(cwd);
    const argumentsText = Array.from(matchComposerDelegatedSkillMentions(input.text))
      .reduceRight(
        (text, mention) => text.slice(0, mention.start) + text.slice(mention.end),
        input.text,
      )
      .trim();
    const commands = new Map<string, (typeof mentions)[number]>();
    for (const mention of mentions) {
      commands.set(`${encodeURIComponent(mention.instanceId)}/${mention.name}`, mention);
    }
    const requests = yield* Effect.forEach(commands, ([key, mention]) =>
      Effect.gen(function* () {
        const commandId = CommandId.make(`command:skill-delegation:${run.id}:${key}`);
        if (yield* threads.hasReceipt(commandId)) return undefined;
        const instanceId = ProviderInstanceId.make(mention.instanceId);
        yield* threads.assertProviderInstanceEnabled({
          projectId: thread.projectId,
          commandId,
          instanceId,
        });
        const providers =
          cwd === undefined
            ? yield* registry.getProviders
            : yield* registry.refreshWorkspaceSnapshot({
                instanceId,
                cwd,
                ...(scanCwd === undefined ? {} : { scanCwd }),
              });
        const provider = providers.find((candidate) => candidate.instanceId === instanceId);
        if (provider === undefined || !supportsProviderSkillDelegation(provider)) {
          return yield* new ProviderSkillDelegationError({
            message: `Provider ${instanceId} is unavailable for skill ${mention.name}.`,
          });
        }
        const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
        const skill = (workspace?.skills ?? provider.skills).find(
          (candidate) => candidate.name === mention.name,
        );
        if (skill === undefined || !isDelegatableProviderSkill(skill)) {
          return yield* new ProviderSkillDelegationError({
            message: `Skill ${mention.name} is no longer available on ${instanceId}.`,
          });
        }
        const model = (workspace?.models ?? provider.models)[0]?.slug;
        if (model === undefined) {
          return yield* new ProviderSkillDelegationError({
            message: `Provider ${instanceId} has no available model.`,
          });
        }
        const modelSelection = { instanceId, model };
        const runtimeMode = yield* resolveRuntimeMode(thread.runtimeMode, undefined, {
          modelSelection,
          supportedRuntimeModes: provider.supportedRuntimeModes,
        });
        return {
          type: "delegated_task.request",
          commandId,
          createdBy: "user",
          creationSource: input.message.creationSource,
          parentThreadId: thread.id,
          parentRunId: run.id,
          parentNodeId: rootNodeId,
          task: argumentsText ? `/${skill.name}\n${argumentsText}` : `/${skill.name}`,
          title: skill.displayName ?? skill.name,
          modelSelection,
          runtimeMode,
          interactionMode: thread.interactionMode,
          completionWake: "always",
        } as const;
      }),
    );
    for (const request of requests) {
      if (request !== undefined) yield* dispatchDelegatedTask(request, input.message.attachments);
    }
    const text = Array.from(matchComposerDelegatedSkillMentions(input.text)).reduceRight(
      (text, mention) => text.slice(0, mention.start) + mention.name + text.slice(mention.end),
      input.text,
    );
    return `${text}\n\n[T3 Code has started the selected skills in child threads. Wait for their completion messages before continuing the requested work.]`;
  },
);
