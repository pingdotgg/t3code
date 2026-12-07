import type {
  ChatAttachment,
  LanGroupId,
  LanGroupMember,
  LanGroupMemberId,
  LanGroupMessage,
  LanGroupWorkPlan,
  ModelSelection,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { createPendingAttachmentId, resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import { LanGroupAiChat } from "../ports/LanGroupAi.ts";
import { LanGroupBoard } from "../ports/LanGroupBoard.ts";
import { type LanGroupAttachmentData, LanGroupBus } from "../ports/LanGroupBus.ts";
import { LanGroupAiBackground } from "./background.ts";
import { chatPrompt, messageImages, parseChatAnswer } from "./logic.ts";
import { makeMentionTasks } from "./mentionTasks.ts";

const GENERATE_TIMEOUT = Duration.seconds(90);

/**
 * The group AI in the chat, on the host: answers a person who @-ed it from the group's whole
 * history and board, with a task draft when they asked for a plan. The work a message hands out
 * goes to `mentionTasks.ts`.
 */
export const makeChat = Effect.gen(function* () {
  const bus = yield* LanGroupBus;
  const board = yield* LanGroupBoard;
  const mentionTasks = yield* makeMentionTasks;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const background = yield* LanGroupAiBackground;

  /** The images as attachment files the text generators read, removed when the scope closes. */
  const imageFiles = Effect.fn("LanGroupAiChat.imageFiles")(function* (
    images: ReadonlyArray<LanGroupAttachmentData>,
  ) {
    if (images.length === 0) return [];
    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
    return yield* Effect.forEach(images, ({ attachment, data }) => {
      const file: ChatAttachment = {
        type: "image",
        id: createPendingAttachmentId(attachment.mimeType.split("/")[1]),
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: data.byteLength,
      };
      const path = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment: file,
      });
      if (path === null) return Effect.succeed([]);
      return Effect.acquireRelease(fs.writeFile(path, data).pipe(Effect.as([file])), () =>
        fs.remove(path, { force: true }).pipe(Effect.ignore),
      );
    }).pipe(Effect.map((files) => files.flat()));
  });

  const ask = Effect.fn("LanGroupAiChat.ask")(function* (
    prompt: string,
    images: ReadonlyArray<LanGroupAttachmentData>,
    chosen: ModelSelection | null,
  ) {
    const settings = yield* serverSettings.getSettings;
    // Providers run in a working directory; a chat answer must not read a checkout.
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lan-group-ai-" });
    const attachments = yield* imageFiles(images);
    const generated = yield* textGeneration
      .generateTranscriptionPostProcessing({
        cwd,
        prompt,
        // The owner's pick for this group's AI, else this machine's setting for such answers.
        modelSelection: chosen ?? settings.textGenerationModelSelection,
        ...(attachments.length === 0 ? {} : { attachments }),
      })
      .pipe(Effect.timeout(GENERATE_TIMEOUT));
    return generated.transcription;
  }, Effect.scoped);

  /** Everything the answer is made from: the history before the message, the board, its images. */
  const askAbout = Effect.fn("LanGroupAiChat.askAbout")(function* (
    groupId: LanGroupId,
    message: LanGroupMessage,
    members: ReadonlyArray<LanGroupMember>,
  ) {
    const group = yield* bus.getGroup(groupId);
    const history = yield* bus.readMessages(groupId, message.seq);
    const { tasks } = yield* board.snapshot(groupId);
    const wanted = messageImages(message);
    const read = yield* Effect.forEach(wanted, (attachment) =>
      bus.readAttachment(groupId, attachment.id).pipe(Effect.option),
    );
    const images = read.flatMap((image) => (image._tag === "Some" ? [image.value] : []));
    const promptWith = (shown: "attached" | "missing" | "none") =>
      chatPrompt({ group, members, history, tasks, message, images: shown });
    const chosen = group.groupAi.modelSelection ?? null;
    if (wanted.length === 0) return yield* ask(promptWith("none"), [], chosen);
    if (images.length < wanted.length) return yield* ask(promptWith("missing"), [], chosen);
    // A model that cannot take images says so by failing: it answers without them, told so.
    return yield* ask(promptWith("attached"), images, chosen).pipe(
      Effect.catch(() => ask(promptWith("missing"), [], chosen)),
    );
  });

  const answer = Effect.fn("LanGroupAiChat.answer")(function* (
    groupId: LanGroupId,
    message: LanGroupMessage,
    authorId: LanGroupMemberId,
    members: ReadonlyArray<LanGroupMember>,
  ) {
    const asked = yield* askAbout(groupId, message, members).pipe(Effect.result);
    const author = { type: "group-ai" } as const;
    if (asked._tag === "Failure") {
      yield* Effect.logWarning("LAN group AI could not answer", { cause: asked.failure });
      yield* bus.postMessage(groupId, {
        author,
        text: "Sorry, I could not answer just now. Please ask again in a moment.",
        replyTo: message.id,
      });
      return;
    }
    const { reply, draft } = parseChatAnswer(asked.success, { members, requestedBy: authorId });
    if (draft !== null) {
      const created = yield* board.createDraft(groupId, {
        title: draft.title,
        requestedBy: authorId,
        sourceMessageId: message.id,
        tasks: draft.tasks,
      });
      yield* bus.postMessage(groupId, {
        author,
        text: reply,
        replyTo: message.id,
        card: { type: "task-draft", draftId: created.id },
      });
    } else if (reply !== "") {
      yield* bus.postMessage(groupId, { author, text: reply, replyTo: message.id });
    }
  });

  const handle = Effect.fn("LanGroupAiChat.handle")(function* (
    groupId: LanGroupId,
    message: LanGroupMessage,
    authorId: LanGroupMemberId,
    workPlan: LanGroupWorkPlan | undefined,
  ) {
    const members = yield* bus.listMembers(groupId);
    if (!members.some((member) => member.id === authorId)) return;
    // A confirmed work plan hands the group AI a task instead of asking it in the chat.
    if (workPlan === undefined && message.mentions.some((mention) => mention.type === "group-ai")) {
      yield* answer(groupId, message, authorId, members);
    }
    yield* mentionTasks.fromMessage(groupId, message, authorId, members, workPlan);
  });

  const onHumanMessage = Effect.fn("LanGroupAiChat.onHumanMessage")(function* (
    groupId: LanGroupId,
    message: LanGroupMessage,
    workPlan?: LanGroupWorkPlan,
  ) {
    // AI and system messages never wake an AI, even if one reaches here.
    const author = message.author;
    if (author.type !== "member") return;
    yield* background.run("chat", handle(groupId, message, author.memberId, workPlan));
  });

  return LanGroupAiChat.of({ onHumanMessage });
});
