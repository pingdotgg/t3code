import { OrchestrationDispatchCommandError, type ThreadId } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "./TextGeneration.ts";

export const generateSnippetTitle = Effect.fn("SnippetTitle.generate")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly text: string;
    readonly heading?: string | undefined;
  }) {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const generator = yield* TextGeneration.TextGeneration;
    const thread = yield* threads.getThreadShell(input.threadId);
    const project = thread && (yield* projects.get(thread.projectId));
    if (!project || Option.isNone(project))
      return yield* new OrchestrationDispatchCommandError({
        message: "Snippet project not found.",
      });
    const { projectId, workspaceRoot } = project.value;
    return yield* generator.generateThreadTitle({
      cwd: workspaceRoot,
      projectId,
      modelSelection: resolveProjectSettings(yield* settings.getSettings, projectId).settings
        .textGenerationModelSelection,
      linkedContext: "",
      instructions:
        "Name the saved passage, not the conversation. Use the section heading as context. Return a specific title of at most 60 characters, in the language of the passage.",
      message: [input.heading, input.text].filter(Boolean).join("\n\n"),
    });
  },
  Effect.mapError(
    () => new OrchestrationDispatchCommandError({ message: "Could not generate snippet title." }),
  ),
);
