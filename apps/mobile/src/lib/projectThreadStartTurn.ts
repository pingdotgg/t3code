import { CommandId, MessageId, ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  deriveThreadTitleSeed,
  threadTitleTextFromPrompt,
} from "@t3tools/client-runtime/operations";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { graphemeCutIndex, trimCutPrefix } from "@t3tools/shared/String";
import { mSource, msg, plural, part } from "gt-react-native";

import type { MessageResolver } from "../i18n/messages";
import type { UploadedMobileAttachment } from "./attachmentUpload";

export interface ProjectThreadStartTurnSpec {
  readonly room?: import("@t3tools/client-runtime/state/team-roster").RoomSettings;
  readonly projectId: ProjectId;
  readonly projectCwd: string;
  readonly threadId: string;
  readonly commandId: string;
  readonly messageId: string;
  readonly createdAt: string;
  readonly text: string;
  readonly titleText?: string;
  readonly context?: OrchestrationMessageContext;
  readonly uploadedAttachments: ReadonlyArray<UploadedMobileAttachment | ChatAttachment>;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly workspaceMode: "local" | "worktree";
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly startFromOrigin: boolean;
  /** Tracked repositories a new worktree takes, by path; absent leaves the choice to the server. */
  readonly worktreeRepositories?: ReadonlyArray<string>;
  /** The group the new thread starts in. */
  readonly group?: ThreadGroup;
}

export function buildProjectThreadStartTurnInput(
  spec: ProjectThreadStartTurnSpec,
  resolve: MessageResolver = mSource,
) {
  const title = deriveThreadTitleSeed(
    { text: spec.titleText ?? spec.text, attachments: spec.uploadedAttachments },
    resolve,
  );
  const isWorktree = spec.workspaceMode === "worktree";
  const modelSelection = spec.room?.teamMembers[0] ?? spec.modelSelection;
  return {
    commandId: CommandId.make(spec.commandId),
    creationSource: "mobile" as const,
    threadId: ThreadId.make(spec.threadId),
    message: {
      messageId: MessageId.make(spec.messageId),
      role: "user" as const,
      text: spec.text,
      ...(spec.context ? { context: spec.context } : {}),
      attachments: spec.uploadedAttachments,
    },
    modelSelection,
    titleSeed: title,
    runtimeMode: spec.runtimeMode,
    interactionMode: spec.interactionMode,
    bootstrap: {
      createThread: {
        ...spec.room,
        projectId: spec.projectId,
        title,
        modelSelection,
        runtimeMode: spec.runtimeMode,
        interactionMode: spec.interactionMode,
        branch: spec.branch,
        worktreePath: isWorktree ? null : spec.worktreePath,
        createdAt: spec.createdAt,
        ...(spec.group ? { group: spec.group } : {}),
      },
      ...(isWorktree
        ? {
            prepareWorktree: {
              projectCwd: spec.projectCwd,
              // The launch needs a base ref; the server ignores it for a plain project folder.
              baseBranch: spec.branch ?? "HEAD",
              ...(spec.startFromOrigin ? { startFromOrigin: true } : {}),
              ...(spec.worktreeRepositories === undefined
                ? {}
                : { repositories: spec.worktreeRepositories.map((path) => ({ path })) }),
            },
            runSetupScript: true,
          }
        : {}),
    },
    createdAt: spec.createdAt,
  };
}

export function deriveThreadTitleFromPrompt(
  value: string,
  resolve: MessageResolver = mSource,
): string {
  const title = threadTitleTextFromPrompt(value, resolve) || resolve(msg("New thread"));
  if (title.length <= 72) return title;
  const characters = Array.from(title.slice(0, 71));
  const cut = Array.from(title.slice(0, splitsSurrogatePair(title, 69) ? 68 : 69)).length;
  const end = graphemeCutIndex(characters, cut);
  return `${trimCutPrefix(characters.slice(0, end).join(""), characters[end] ?? "")}...`;
}

/** Titles a new task the server has not created yet; one with only attachments shows their count. */
export function deriveUnsentThreadTitle(
  input: { readonly text: string; readonly attachments: ReadonlyArray<unknown> },
  resolve: MessageResolver = mSource,
): string {
  if (input.text.trim().length > 0 || input.attachments.length === 0) {
    return deriveThreadTitleFromPrompt(input.text, resolve);
  }
  return resolve(
    msg`${plural(
      { count: input.attachments.length },
      {
        one: part`${{ count: input.attachments.length }} attachment`,
        other: part`${{ count: input.attachments.length }} attachments`,
      },
    )}`,
  );
}
