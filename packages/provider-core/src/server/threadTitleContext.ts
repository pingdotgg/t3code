import { withoutAskInstruction } from "@t3tools/shared/askPrompt";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  isCompactionCommandMessage,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
} from "@t3tools/contracts/orchestrationV2";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { voiceMessageDuration } from "@t3tools/shared/speech";

export type ThreadTitleMessage = {
  readonly role: "user" | "assistant" | "system" | "reasoning";
  readonly text: string;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  readonly createdBy?: OrchestrationV2Actor | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
};

const isAutomatedNotice = (message: ThreadTitleMessage) =>
  isCompactionCommandMessage(message) ||
  (message.role === "user" && message.createdBy === "agent" && message.creationSource === "server");

// The title model cannot hear a recording, so it is named for what it is, not its file name.
export const VOICE_MESSAGE = "voice message (not transcribed)";
const MAX_CONTEXT = 8_000;
const MAX_MESSAGE = 2_000;
const MIN_LATER_USER_MESSAGE = 160;
const OMITTED = "[Earlier content truncated]\n\n";
const TRUNCATED = "\n[Content truncated]\n";

export function limitTitleMessage(text: string, budget: number): string {
  if (text.length <= budget) return text;
  if (budget <= TRUNCATED.length) return "";
  const available = budget - TRUNCATED.length;
  let head = Math.ceil(available / 2);
  let tail = available - head;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = text.charCodeAt(head - 1);
  if (last >= 0xd800 && last <= 0xdbff) head -= 1;
  const first = text.charCodeAt(text.length - tail);
  if (tail > 0 && first >= 0xdc00 && first <= 0xdfff) tail -= 1;
  return `${text.slice(0, head)}${TRUNCATED}${tail > 0 ? text.slice(-tail) : ""}`;
}

export function formatThreadTitleContext(messages: ReadonlyArray<ThreadTitleMessage>) {
  const sections = messages.flatMap((source, index) => {
    const text = isAttachmentOnlyBootstrapPrompt(source.text)
      ? ""
      : withoutAskInstruction(source.text);
    const message = text === source.text ? source : { ...source, text };
    // Thinking traces dwarf answers without identifying the thread subject.
    if (
      message.role === "system" ||
      message.role === "reasoning" ||
      isAutomatedNotice(message) ||
      (!message.text.trim() && !message.attachments?.length)
    )
      return [];
    return [{ index, message, prefix: `${message.role.toUpperCase()}:\n` }];
  });
  const formatted = new Map<number, string>();
  const contentsFor = (section: (typeof sections)[number]) => {
    const cached = formatted.get(section.index);
    if (cached !== undefined) return cached;
    const text = assistantCitationsToPlainText(section.message.text).trim();
    const names = section.message.attachments
      ?.map((attachment) =>
        voiceMessageDuration(attachment) === null ? attachment.name : VOICE_MESSAGE,
      )
      .join(", ");
    const contents = [text, ...(names ? [`[Attachments: ${names}]`] : [])]
      .filter(Boolean)
      .join("\n");
    formatted.set(section.index, contents);
    return contents;
  };
  const selected = new Map<number, string>();
  let remaining = MAX_CONTEXT - OMITTED.length;
  const add = (section: (typeof sections)[number], budget: number) => {
    if (selected.has(section.index)) return;
    const limit = Math.min(budget, remaining) - section.prefix.length - 2;
    if (limit <= TRUNCATED.length) return;
    const contents = limitTitleMessage(contentsFor(section), limit);
    if (!contents) return;
    const text = section.prefix + contents;
    selected.set(section.index, text);
    remaining -= text.length + 2;
  };

  const firstUser = sections.find((section) => section.message.role === "user");
  if (firstUser) add(firstUser, MAX_MESSAGE);
  const laterUsers = sections.filter(
    (section) => section.message.role === "user" && section !== firstUser,
  );
  // Split the user budget evenly so a long run of detailed requests keeps its oldest ones.
  const share = Math.max(
    MIN_LATER_USER_MESSAGE,
    Math.floor((remaining - 2_000) / Math.max(1, laterUsers.length)),
  );
  for (const section of laterUsers.toReversed()) {
    add(section, Math.min(MAX_MESSAGE, share, remaining - 2_000));
  }
  for (const section of sections.toReversed()) {
    if (section.message.role === "assistant") add(section, MAX_MESSAGE);
  }
  for (const role of ["user", "assistant"] as const) {
    for (const section of sections.toReversed()) {
      const previous = selected.get(section.index);
      if (section.message.role !== role || previous === undefined) continue;
      const expanded =
        section.prefix +
        limitTitleMessage(
          contentsFor(section),
          previous.length + remaining - section.prefix.length,
        );
      remaining -= expanded.length - previous.length;
      selected.set(section.index, expanded);
    }
  }
  const retained = sections.filter((section) => selected.has(section.index));
  const truncated = retained.some(
    (section) => selected.get(section.index) !== section.prefix + contentsFor(section),
  );
  const attachments = retained.flatMap((section) => section.message.attachments ?? []);
  const firstAttachment = firstUser?.message.attachments?.[0];
  const recentAttachments = attachments.filter(
    (attachment) => attachment.id !== firstAttachment?.id,
  );
  return {
    message: `${truncated || retained.length < sections.length ? OMITTED : ""}${retained.map((section) => selected.get(section.index)).join("\n\n")}`,
    attachments: [
      ...(firstAttachment ? [firstAttachment] : []),
      ...recentAttachments.slice(firstAttachment ? -3 : -4),
    ],
  };
}
