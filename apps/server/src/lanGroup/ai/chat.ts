import type {
  LanGroupId,
  LanGroupMember,
  LanGroupMemberId,
  LanGroupMessage,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as ServerSettings from "../../serverSettings.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import { LanGroupAiChat, LanGroupJobs } from "../ports/LanGroupAi.ts";
import { LanGroupBoard } from "../ports/LanGroupBoard.ts";
import { LanGroupBus } from "../ports/LanGroupBus.ts";
import { LanGroupAiBackground } from "./background.ts";
import { chatPrompt, parseChatAnswer, taskFromMention } from "./logic.ts";

const GENERATE_TIMEOUT = Duration.seconds(90);
/** What the group AI remembers of each chat; the host keeps the messages themselves. */
const REMEMBERED = 20;

/**
 * The group AI in the chat, on the host: answers a person who @-ed it, with a task draft when they
 * asked for a plan, and turns "@someone's AI do this" into a task for that AI.
 */
export const makeChat = Effect.gen(function* () {
  const bus = yield* LanGroupBus;
  const board = yield* LanGroupBoard;
  const jobs = yield* LanGroupJobs;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const background = yield* LanGroupAiBackground;
  const recent = new Map<string, Array<LanGroupMessage>>();

  const remember = (groupId: LanGroupId, message: LanGroupMessage) => {
    const kept = (recent.get(groupId) ?? []).filter((entry) => entry.id !== message.id);
    recent.set(groupId, [...kept, message].slice(-REMEMBERED));
  };

  const ask = Effect.fn("LanGroupAiChat.ask")(function* (prompt: string) {
    const settings = yield* serverSettings.getSettings;
    // Providers run in a working directory; a chat answer must not read a checkout.
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lan-group-ai-" });
    const generated = yield* textGeneration
      .generateTranscriptionPostProcessing({
        cwd,
        prompt,
        modelSelection: settings.textGenerationModelSelection,
      })
      .pipe(Effect.timeout(GENERATE_TIMEOUT));
    return generated.transcription;
  }, Effect.scoped);

  const answer = Effect.fn("LanGroupAiChat.answer")(function* (
    groupId: LanGroupId,
    message: LanGroupMessage,
    authorId: LanGroupMemberId,
    members: ReadonlyArray<LanGroupMember>,
  ) {
    const group = yield* bus.getGroup(groupId);
    const asked = yield* ask(
      chatPrompt({ group, members, recent: recent.get(groupId) ?? [], message }),
    ).pipe(Effect.result);
    const author = { type: "group-ai" } as const;
    if (asked._tag === "Failure") {
      yield* Effect.logWarning("LAN group AI could not answer", { cause: asked.failure });
      remember(
        groupId,
        yield* bus.postMessage(groupId, {
          author,
          text: "Sorry, I could not answer just now. Please ask again in a moment.",
          replyTo: message.id,
        }),
      );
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
      remember(
        groupId,
        yield* bus.postMessage(groupId, {
          author,
          text: reply,
          replyTo: message.id,
          card: { type: "task-draft", draftId: created.id },
        }),
      );
    } else if (reply !== "") {
      remember(
        groupId,
        yield* bus.postMessage(groupId, { author, text: reply, replyTo: message.id }),
      );
    }
  });

  const assign = Effect.fn("LanGroupAiChat.assign")(function* (
    groupId: LanGroupId,
    message: LanGroupMessage,
    authorId: LanGroupMemberId,
    members: ReadonlyArray<LanGroupMember>,
    aiMemberIds: ReadonlyArray<LanGroupMemberId>,
  ) {
    const { title, details } = taskFromMention(message.text, members);
    for (const memberId of aiMemberIds) {
      yield* board.createTask(groupId, {
        title,
        details,
        acceptanceCriteria: [],
        assignee: { type: "member-ai", memberId },
        requestedBy: authorId,
        sourceMessageId: message.id,
      });
    }
    // The host offered ready tasks after this message's command, before these existed.
    yield* jobs.offerReady(groupId);
  });

  const handle = Effect.fn("LanGroupAiChat.handle")(function* (
    groupId: LanGroupId,
    message: LanGroupMessage,
    authorId: LanGroupMemberId,
  ) {
    const members = yield* bus.listMembers(groupId);
    if (!members.some((member) => member.id === authorId)) return;
    remember(groupId, message);
    const aiMemberIds = [
      ...new Set(
        message.mentions.flatMap((mention) =>
          mention.type === "member-ai" && members.some((member) => member.id === mention.memberId)
            ? [mention.memberId]
            : [],
        ),
      ),
    ];
    if (message.mentions.some((mention) => mention.type === "group-ai")) {
      yield* answer(groupId, message, authorId, members);
    }
    if (aiMemberIds.length > 0) yield* assign(groupId, message, authorId, members, aiMemberIds);
  });

  const onHumanMessage = Effect.fn("LanGroupAiChat.onHumanMessage")(function* (
    groupId: LanGroupId,
    message: LanGroupMessage,
  ) {
    // AI and system messages never wake an AI, even if one reaches here.
    const author = message.author;
    if (author.type !== "member") return;
    yield* background.run("chat", handle(groupId, message, author.memberId));
  });

  return LanGroupAiChat.of({ onHumanMessage });
});
