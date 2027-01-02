import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import type * as CodexSchema from "effect-codex-app-server/schema";

import { createAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import { isCodexAudio } from "./CodexAudio.ts";

type McpItem = Extract<CodexSchema.V2ThreadItem, { type: "mcpToolCall" }>;

export function isCodexSoundTool(item: Pick<McpItem, "server" | "tool">) {
  return (
    item.server === "codex_apps" &&
    (item.tool === "sound.generate_audio" ||
      item.tool === "sound.extend_audio" ||
      item.tool === "sound.get_audio_result")
  );
}

// Sound also returns a private continuation file. Only the WAV is a playable asset.
const decodeClip = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("resource_link"),
    uri: Schema.String.check(Schema.isPattern(/^sediment:\/\//)),
    mimeType: Schema.Literal("audio/wav"),
    name: Schema.String.check(
      Schema.isPattern(/^(?:music|sound)-\d{1,3}(?:\.\d{1,2})?s-[a-f0-9]{12}\.wav$/),
    ),
    size: Schema.Int.check(Schema.isGreaterThan(44), Schema.isLessThanOrEqualTo(116_000_000)),
    _meta: Schema.Struct({
      "openai/downloadUrl": Schema.String.check(
        Schema.isPattern(/^https:\/\/sdmnt[a-z0-9]+\.oaiusercontent\.com\//),
      ),
    }),
  }),
);

export type CodexSoundClip = Option.Option.Value<ReturnType<typeof decodeClip>>;

export function codexSoundDeliveryFailure(item: McpItem, reason: "save" | "turn-ended"): McpItem {
  return {
    ...item,
    status: "failed",
    error: {
      message:
        reason === "turn-ended"
          ? "The turn ended before T3 Code could deliver the audio."
          : "T3 Code could not save the generated audio.",
    },
    result: null,
  };
}

// Keep the text a user can act on, without copying resource links or block metadata.
export function codexSoundText(result: CodexSchema.V2McpToolCallResult) {
  const text = result.content.flatMap((block) =>
    Predicate.isObject(block) && block.type === "text" && typeof block.text === "string"
      ? [{ type: "text", text: block.text }]
      : [],
  );
  return text.length > 0 ? text : undefined;
}

export function codexSoundResult(item: McpItem): { item: McpItem; resource?: CodexSoundClip } {
  if (item.status !== "completed" || !item.result) return { item };
  const { content, structuredContent } = item.result;
  if (
    item.error != null ||
    (Predicate.isObject(structuredContent) && structuredContent.isError === true) ||
    content.some((block) => Predicate.isObject(block) && block.isError === true)
  ) {
    return { item: { ...item, status: "failed" } };
  }
  let hasWav = false;
  for (const block of content) {
    if (
      !Predicate.isObject(block) ||
      block.type !== "resource_link" ||
      block.mimeType !== "audio/wav"
    )
      continue;
    hasWav = true;
    const clip = decodeClip(block);
    if (Option.isSome(clip)) return { item, resource: clip.value };
  }
  return { item: hasWav ? codexSoundDeliveryFailure(item, "save") : item };
}

// The caller's scope owns the file: it is removed when that scope closes, unless keep() ran.
export const saveCodexSound = Effect.fn("CodexSound.save")(
  function* (clip: CodexSoundClip, attachmentsDir: string, threadId: string) {
    const id = createAttachmentId(threadId, ".wav");
    if (!id) return;
    const attachment: ChatFileAttachment = {
      type: "file",
      id,
      mimeType: clip.mimeType,
      name: clip.name,
      sizeBytes: clip.size,
    };
    const path = resolveAttachmentPath({ attachmentsDir, attachment });
    if (!path) return;
    const fs = yield* FileSystem.FileSystem;
    const response = yield* HttpClient.get(clip._meta["openai/downloadUrl"]);
    if (response.status !== 200) return;
    let keep = false;
    yield* Effect.addFinalizer(() =>
      keep ? Effect.void : fs.remove(path, { force: true }).pipe(Effect.ignore),
    );
    const file = yield* fs.open(path, { flag: "wx+", mode: 0o600 });
    let bytes = 0;
    yield* response.stream.pipe(
      Stream.takeWhile((chunk) => (bytes += chunk.byteLength) <= clip.size),
      Stream.runForEach((chunk) => file.writeAll(chunk)),
    );
    if (bytes !== clip.size) return;
    yield* file.seek(0n, "start");
    if (!(yield* isCodexAudio(file, ".wav", bytes))) return;
    return { path, attachment, keep: () => void (keep = true) };
  },
  Effect.timeout("60 seconds"),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  Effect.orElseSucceed(() => undefined),
);
