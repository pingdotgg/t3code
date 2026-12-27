import { CommandId } from "@t3tools/contracts/baseSchemas";
import {
  PipelineFeishuInvalid,
  PipelineFeishuMissing,
  type PipelineFeishuPreparedThread,
  type PipelineFeishuTicket,
} from "@t3tools/contracts/pipelineFeishu";
import type { PipelineKnowledgeInvalid } from "@t3tools/contracts/pipelineKnowledge";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import { firstListedModel, replaceHiddenModel } from "@t3tools/shared/listedModels";
import { formatReferenceToken, formatReferenceUri } from "@t3tools/shared/pipelineReferences";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import type * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Links from "../references/links.ts";
import { makeStore } from "./store.ts";

type Failure =
  | PipelineFeishuInvalid
  | PipelineFeishuMissing
  | PipelineKnowledgeInvalid
  | Projects.ProjectStoreV2Error
  | SqlError.SqlError
  | Schema.SchemaError
  | ServerSettingsError
  | ThreadLaunch.ThreadLaunchError
  | ThreadManagement.ThreadManagementProviderInstanceDisabledError;

export class FeishuThreads extends Context.Service<
  FeishuThreads,
  {
    readonly prepareThread: (id: string) => Effect.Effect<PipelineFeishuPreparedThread, Failure>;
    readonly startThread: (id: string) => Effect.Effect<PipelineFeishuPreparedThread, Failure>;
  }
>()("t3/pipeline/feishu/threads/FeishuThreads") {}

function threadPrompt(ticket: PipelineFeishuTicket) {
  const reference = formatReferenceToken(
    `Feishu #${ticket.id}`,
    formatReferenceUri("feishu", ticket.id),
  );
  const question = ticket.text || "See the Feishu screenshot.";
  const attachments = ticket.attachments.map(({ name, url }) =>
    url ? `- [${name}](<${url}>)` : `- ${name} (see the original Feishu message)`,
  );
  return [reference, question, attachments.join("\n")].filter(Boolean).join("\n\n");
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* makeStore;
  const projects = yield* Projects.ProjectStoreV2;
  const launch = yield* ThreadLaunch.ThreadLaunchService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const links = yield* Links.ReferenceLinks;
  const conversions = yield* Semaphore.make(1);

  const prepareThread = Effect.fn("FeishuThreads.prepareThread")(function* (id: string) {
    const ticket = yield* store.get(id);
    if (!ticket) return yield* new PipelineFeishuMissing({ code: "ticket" });
    if (!ticket.projectId || Option.isNone(yield* projects.get(ticket.projectId)))
      return yield* new PipelineFeishuInvalid({ code: "project" });
    return {
      projectId: ticket.projectId,
      prompt: threadPrompt(ticket),
      title: graphemePrefix(ticket.text.replace(/\s+/g, " ").trim(), 90) || `Feishu #${ticket.id}`,
      threadId: ticket.spawnedThreadId,
    };
  });

  const startThread = Effect.fn("FeishuThreads.startThread")(function* (id: string) {
    const prepared = yield* prepareThread(id);
    if (prepared.threadId !== null) return prepared;
    const { projectId } = prepared;
    const project = yield* projects.get(projectId);
    if (Option.isNone(project)) return yield* new PipelineFeishuInvalid({ code: "project" });
    const effective = resolveProjectSettings(
      yield* settings.getSettings,
      projectId,
      project.value,
    ).settings;
    const models = {
      settings: effective,
      providers: yield* providers.getProviders,
      managedPolicy: settings.managedPolicy,
    };
    const { selection } = resolveNewThreadModelSelection({
      ...models,
      projectId,
      now: DateTime.toEpochMillis(yield* DateTime.now),
      defaultSelection:
        replaceHiddenModel(models, projectId, effective.defaultModelSelection) ??
        firstListedModel(models, projectId, null),
      fallbackSelection: replaceHiddenModel(models, projectId, effective.fallbackModelSelection),
    });
    if (!selection) return yield* new PipelineFeishuInvalid({ code: "model" });

    const commandId = CommandId.make(`feishu:convert:${id}`);
    const repositories = yield* launch
      .childWorktreeRepositories({ projectId, parentWorktreePath: null })
      .pipe(
        Effect.catchTags({
          TaskFolderError: () => new PipelineFeishuInvalid({ code: "worktree" }),
        }),
      );
    const workspaceStrategy = {
      type: "worktree" as const,
      baseRef: "HEAD",
      ...(repositories === undefined ? {} : { repositories }),
    };
    yield* launch.checkWorktreeBase({ projectId, commandId, workspaceStrategy }).pipe(
      Effect.catchTags({
        TaskFolderError: () => new PipelineFeishuInvalid({ code: "worktree" }),
        ThreadLaunchBaseRefError: () => new PipelineFeishuInvalid({ code: "worktree" }),
        ThreadLaunchBranchExistsError: () => new PipelineFeishuInvalid({ code: "worktree" }),
        ThreadLaunchBranchConflictError: () => new PipelineFeishuInvalid({ code: "worktree" }),
        ThreadLaunchNotRepositoryError: () => new PipelineFeishuInvalid({ code: "worktree" }),
        ThreadLaunchRepositoryUnusableError: () => new PipelineFeishuInvalid({ code: "worktree" }),
      }),
    );
    const result = yield* launch.launch({
      projectId,
      commandId,
      workspaceStrategy,
      title: prepared.title,
      titleRenamed: true,
      modelSelection: selection,
      runtimeMode: effective.defaultRuntimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdBy: "user",
      creationSource: "server",
    });
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* store.convert(id, result.threadId);
        yield* links.addManual({
          fromUri: formatReferenceUri("thread", result.threadId),
          toUri: formatReferenceUri("feishu", id),
        });
      }),
    );
    return { ...prepared, threadId: result.threadId };
  }, conversions.withPermits(1));

  return FeishuThreads.of({ prepareThread, startThread });
});

export const layer = Layer.effect(FeishuThreads, make);
