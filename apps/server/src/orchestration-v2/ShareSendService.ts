import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type ChatAttachment,
  ChatAttachmentId,
  getProviderAttachmentLimitError,
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts/chatAttachment";
import type {
  ShareSendAttachmentInput,
  ShareSendRequest,
  ShareSendResponse,
} from "@t3tools/contracts/environmentHttp";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import * as Base64 from "effect/encoding/Base64";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  attachmentFileExtension,
  attachmentRelativePath,
  chatAttachmentStableKey,
  createAttachmentId,
  createDeterministicAttachmentId,
} from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import { parseBase64DataUrl } from "../imageMime.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

export class ShareSendValidationError extends Schema.TaggedError<ShareSendValidationError>()(
  "ShareSendValidationError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class ShareSendTargetNotFoundError extends Schema.TaggedError<ShareSendTargetNotFoundError>()(
  "ShareSendTargetNotFoundError",
  {
    target: Schema.Literals(["thread", "project"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class ShareSendInternalError extends Schema.TaggedError<ShareSendInternalError>()(
  "ShareSendInternalError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type ShareSendError =
  | ShareSendValidationError
  | ShareSendTargetNotFoundError
  | ShareSendInternalError;

export class ShareSendService extends Context.Service<
  ShareSendService,
  {
    readonly send: (input: ShareSendRequest) => Effect.Effect<ShareSendResponse, ShareSendError>;
  }
>()("t3/orchestration-v2/ShareSendService") {}

function deriveInitialThreadTitle(
  text: string,
  attachments: ReadonlyArray<ShareSendAttachmentInput>,
) {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine) {
    return firstLine.length > 64 ? `${firstLine.slice(0, 61)}...` : firstLine;
  }
  const firstAttachment = attachments[0]?.name.trim();
  if (firstAttachment) {
    return firstAttachment.length > 64 ? `${firstAttachment.slice(0, 61)}...` : firstAttachment;
  }
  return "Shared item";
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;

  const persistShareAttachments = Effect.fn("ShareSendService.persistAttachments")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly attachments: ReadonlyArray<ShareSendAttachmentInput>;
    }) {
      if (input.attachments.length === 0) {
        return [] as ReadonlyArray<ChatAttachment>;
      }
      const limitError = getProviderAttachmentLimitError(input.attachments);
      if (limitError !== undefined) {
        return yield* new ShareSendValidationError({ detail: limitError });
      }
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new ShareSendInternalError({
              detail: "Could not prepare attachment storage.",
              cause,
            }),
        ),
      );
      return yield* Effect.forEach(
        input.attachments.map((attachment, index) => ({ attachment, index })),
        Effect.fn("ShareSendService.persistAttachment")(function* ({ attachment, index }) {
          const isImage = attachment.type === "image";
          if (isImage) {
            if (!isProviderSendTurnSupportedImageMimeType(attachment.mimeType)) {
              return yield* new ShareSendValidationError({
                detail: `Unsupported image type for ${attachment.name}.`,
              });
            }
            if (attachment.sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
              return yield* new ShareSendValidationError({
                detail: `Image ${attachment.name} exceeds the maximum allowed size.`,
              });
            }
          } else if (attachment.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
            return yield* new ShareSendValidationError({
              detail: `File ${attachment.name} exceeds the maximum allowed size.`,
            });
          }

          const parsed = parseBase64DataUrl(attachment.dataUrl);
          if (parsed === null || parsed.mimeType !== attachment.mimeType.toLowerCase()) {
            return yield* new ShareSendValidationError({
              detail: `Attachment ${attachment.name} has an invalid payload.`,
            });
          }
          const bytes = yield* Effect.fromResult(Base64.decode(parsed.base64)).pipe(
            Effect.mapError(
              () =>
                new ShareSendValidationError({
                  detail: `Attachment ${attachment.name} is not valid base64.`,
                }),
            ),
          );
          if (bytes.byteLength !== attachment.sizeBytes) {
            return yield* new ShareSendValidationError({
              detail: `Attachment ${attachment.name} size does not match its payload.`,
            });
          }

          const rawId = isImage
            ? createDeterministicAttachmentId(
                input.threadId,
                chatAttachmentStableKey(input.messageId, index, bytes),
              )
            : createAttachmentId(input.threadId, attachmentFileExtension(attachment.name));
          if (rawId === null) {
            return yield* new ShareSendInternalError({
              detail: "Could not allocate an attachment identifier.",
            });
          }

          const persisted: ChatAttachment = isImage
            ? {
                type: "image",
                id: ChatAttachmentId.make(rawId),
                name: attachment.name,
                mimeType: attachment.mimeType,
                sizeBytes: attachment.sizeBytes,
              }
            : {
                type: "file",
                id: ChatAttachmentId.make(rawId),
                name: attachment.name,
                mimeType: attachment.mimeType,
                sizeBytes: attachment.sizeBytes,
              };
          const relativePath = attachmentRelativePath(persisted);
          if (relativePath === null) {
            return yield* new ShareSendInternalError({
              detail: `Could not resolve storage path for ${attachment.name}.`,
            });
          }
          yield* fileSystem.writeFile(path.join(config.attachmentsDir, relativePath), bytes).pipe(
            Effect.mapError(
              (cause) =>
                new ShareSendInternalError({
                  detail: `Could not persist attachment ${attachment.name}.`,
                  cause,
                }),
            ),
          );
          return persisted;
        }),
        { concurrency: 2 },
      );
    },
  );

  const resolveDefaultModelSelection = Effect.fn("ShareSendService.resolveDefaultModelSelection")(
    function* (projectId: ProjectId) {
      const project = yield* projectStore.get(projectId).pipe(
        Effect.mapError(
          (cause) =>
            new ShareSendInternalError({
              detail: "Could not read target project.",
              cause,
            }),
        ),
      );
      if (Option.isNone(project) || project.value.deletedAt !== null) {
        return yield* new ShareSendTargetNotFoundError({
          target: "project",
          detail: "Project not found.",
        });
      }
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new ShareSendInternalError({
              detail: "Could not read server settings.",
              cause,
            }),
        ),
      );
      const resolved = resolveProjectSettings(
        settings,
        project.value.projectId,
        project.value,
      ).settings;
      if (resolved.defaultModelSelection !== null) {
        return {
          modelSelection: resolved.defaultModelSelection,
          runtimeMode: resolved.defaultRuntimeMode,
        };
      }
      const providers = yield* providerRegistry.getProviders;
      const enabledProvider = providers.find(
        (provider) => provider.enabled && provider.models.length > 0,
      );
      const firstModel = enabledProvider?.models[0];
      if (!enabledProvider || !firstModel) {
        return yield* new ShareSendValidationError({
          detail: "No enabled model provider is available to start a new thread.",
        });
      }
      return {
        modelSelection: {
          instanceId: enabledProvider.instanceId,
          model: firstModel.slug,
        },
        runtimeMode: resolved.defaultRuntimeMode,
      };
    },
  );

  const send: ShareSendService["Service"]["send"] = Effect.fn("ShareSendService.send")(
    function* (input) {
      const attachmentsInput = input.attachments ?? [];
      if (input.text.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
        return yield* new ShareSendValidationError({
          detail: "Message text exceeds the maximum allowed length.",
        });
      }
      if (input.text.trim().length === 0 && attachmentsInput.length === 0) {
        return yield* new ShareSendValidationError({
          detail: "Provide message text or at least one attachment.",
        });
      }
      if (input.threadId === undefined && input.projectId === undefined) {
        return yield* new ShareSendValidationError({
          detail: "Specify either threadId or projectId.",
        });
      }

      const commandId = input.commandId ?? CommandId.make(yield* randomUuidV4);
      const messageId = MessageId.make(yield* randomUuidV4);

      if (input.threadId !== undefined) {
        const projection = yield* threadManagement
          .getThreadProjection(input.threadId)
          .pipe(
            Effect.mapError(
              () =>
                new ShareSendTargetNotFoundError({ target: "thread", detail: "Thread not found." }),
            ),
          );
        if (projection.thread.deletedAt !== null || projection.thread.archivedAt !== null) {
          return yield* new ShareSendTargetNotFoundError({
            target: "thread",
            detail: "Thread is archived or deleted.",
          });
        }
        const persistedAttachments = yield* persistShareAttachments({
          threadId: projection.thread.id,
          messageId,
          attachments: attachmentsInput,
        });
        yield* threadManagement
          .sendToThread({
            projectId: projection.thread.projectId,
            commandId,
            threadId: projection.thread.id,
            messageId,
            text: input.text,
            attachments: persistedAttachments,
            mode: "auto",
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ShareSendInternalError({
                  detail: "Could not send message to thread.",
                  cause,
                }),
            ),
          );
        return {
          threadId: projection.thread.id,
          projectId: projection.thread.projectId,
          messageId,
          created: false,
        };
      }

      const projectId = input.projectId!;
      const { modelSelection, runtimeMode } = yield* resolveDefaultModelSelection(projectId);
      const threadId = ThreadId.make(yield* randomUuidV4);
      const persistedAttachments = yield* persistShareAttachments({
        threadId,
        messageId,
        attachments: attachmentsInput,
      });
      const launched = yield* threadLaunch
        .launch({
          commandId,
          threadId,
          projectId,
          title: deriveInitialThreadTitle(input.text, attachmentsInput),
          generateTitle: true,
          modelSelection,
          runtimeMode,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          workspaceStrategy: { type: "root" },
          initialMessage: {
            messageId,
            text: input.text,
            attachments: persistedAttachments,
          },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ShareSendInternalError({
                detail: "Could not start a new thread for shared content.",
                cause,
              }),
          ),
        );

      return {
        threadId: launched.threadId,
        projectId,
        messageId,
        created: true,
      };
    },
  );

  return ShareSendService.of({ send });
});

export const layer = Layer.effect(ShareSendService, make);
