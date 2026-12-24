import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { hasWavHeader } from "@t3tools/provider-core/server/attachmentPrompt";
import { hasM4aHeader, type makeVoiceDecoder } from "@t3tools/shared/m4a";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";

function hasWavAudio(bytes: Buffer): boolean {
  const riffSize = bytes.readUInt32LE(4);
  const end = riffSize === 0xffffffff ? bytes.length : riffSize + 8;
  let blockAlign = 0;
  for (let offset = 12; offset + 8 <= end;) {
    const tag = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    offset += 8;
    if (tag === "data") {
      const length = size === 0xffffffff && riffSize === 0xffffffff ? end - offset : size;
      return blockAlign > 0 && length >= blockAlign && offset + length <= end;
    }
    if (offset + size > end) return false;
    if (tag === "fmt ") {
      if (size < 16 || !bytes.readUInt16LE(offset + 2) || !bytes.readUInt32LE(offset + 4))
        return false;
      blockAlign = bytes.readUInt16LE(offset + 12);
    }
    offset += size + (size & 1);
  }
  return false;
}

/** WAV and M4A recordings as ACP audio blocks, for an agent that advertises audio prompts. */
export const promptAudioBlocks = Effect.fn("AcpPromptAudio.blocks")(function* (input: {
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
  readonly fileSystem: FileSystem.FileSystem;
  readonly decodeVoice: Effect.Success<typeof makeVoiceDecoder>;
}) {
  const blocks: Array<EffectAcpSchema.ContentBlock> = [];
  // Five minutes of 16 kHz mono PCM16 fits in 10 MiB. Larger files stay path-only.
  let remaining = 10 * 1024 * 1024;
  for (const attachment of input.attachments) {
    const m4a = attachment.name.toLowerCase().endsWith(".m4a");
    if (
      attachment.type !== "file" ||
      ("source" in attachment && attachment.source?._tag === "pasted-text") ||
      (!m4a && !attachment.name.toLowerCase().endsWith(".wav")) ||
      attachment.sizeBytes <= 44 ||
      attachment.sizeBytes > remaining
    )
      continue;
    const path = input.resolveAttachmentPath(attachment);
    if (path === null) continue;
    const bytes = yield* input.fileSystem
      .stream(path, { bytesToRead: attachment.sizeBytes + 1 })
      .pipe(
        Stream.takeWhile(
          (chunk, index) =>
            index > 0 ||
            (m4a
              ? hasM4aHeader(chunk)
              : hasWavHeader(Buffer.from(chunk.subarray(0, 12)), attachment.sizeBytes)),
        ),
        Stream.runCollect,
        Effect.map((chunks) => Buffer.concat(chunks)),
        Effect.option,
      );
    if (Option.isNone(bytes) || bytes.value.length !== attachment.sizeBytes) continue;
    let wav = bytes.value;
    if (m4a) {
      const pcm = yield* input.decodeVoice(wav, remaining - 44);
      if (Option.isNone(pcm)) continue;
      wav = Buffer.from(encodeSpeechWav({ s16le: pcm.value }).buffer);
    } else if (!hasWavAudio(wav)) continue;
    remaining -= wav.length;
    // ACP audio has no filename, and some files in the list may be path-only.
    if (input.attachments.length > 1) blocks.push({ type: "text", text: `[Audio from ${path}]` });
    blocks.push({
      type: "audio",
      data: wav.toString("base64"),
      mimeType: "audio/wav",
    });
  }
  return blocks;
});
