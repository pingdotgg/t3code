import {
  type ChatAttachment,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import {
  hasWavHeader,
  isProviderNativeImageAttachment,
} from "@t3tools/provider-core/server/attachmentPrompt";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { hasM4aHeader } from "@t3tools/shared/m4a";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";

// Five minutes of 16 kHz mono PCM16 fits in 10 MiB. Larger files stay path-only.
const ACP_MAX_AUDIO_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export type AcpVoiceDecoder = (
  audio: Uint8Array,
  maxBytes: number,
) => Effect.Effect<Option.Option<Uint8Array>>;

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

export const buildAcpAudioAttachmentBlocks = Effect.fn("buildAcpAudioAttachmentBlocks")(
  function* (input: {
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
    readonly decodeVoice: AcpVoiceDecoder;
    readonly includePathLabels?: boolean | undefined;
  }): Effect.fn.Return<ReadonlyArray<EffectAcpSchema.ContentBlock>, never, FileSystem.FileSystem> {
    const fileSystem = yield* FileSystem.FileSystem;
    const blocks: Array<EffectAcpSchema.ContentBlock> = [];
    let remaining = ACP_MAX_AUDIO_ATTACHMENT_BYTES;

    for (const attachment of input.attachments) {
      const m4a = attachment.name.toLowerCase().endsWith(".m4a");
      if (
        attachment.type !== "file" ||
        ("source" in attachment && attachment.source?._tag === "pasted-text") ||
        (!m4a && !attachment.name.toLowerCase().endsWith(".wav")) ||
        attachment.sizeBytes <= 44 ||
        attachment.sizeBytes > remaining
      ) {
        continue;
      }
      const path = input.resolveAttachmentPath(attachment);
      if (path === null) continue;
      const bytes = yield* fileSystem.stream(path, { bytesToRead: attachment.sizeBytes + 1 }).pipe(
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
      } else if (!hasWavAudio(wav)) {
        continue;
      }
      remaining -= wav.length;
      // ACP audio has no filename, and some files in the list may be path-only.
      if (input.includePathLabels) {
        blocks.push({ type: "text", text: `[Audio from ${path}]` });
      }
      blocks.push({
        type: "audio",
        data: wav.toString("base64"),
        mimeType: "audio/wav",
      });
    }

    return blocks;
  },
);

/**
 * Inline image and audio blocks for ACP text-generation helpers where unreadable or oversized
 * attachments should be skipped instead of failing the request.
 */
export const buildAcpInlineMediaBlocks = Effect.fn("buildAcpInlineMediaBlocks")(function* (input: {
  readonly attachments: ReadonlyArray<ChatAttachment> | undefined;
  readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
  readonly promptCapabilities: EffectAcpSchema.AgentCapabilities["promptCapabilities"];
  readonly decodeVoice: AcpVoiceDecoder;
}): Effect.fn.Return<ReadonlyArray<EffectAcpSchema.ContentBlock>, never, FileSystem.FileSystem> {
  if (!input.attachments?.length) return [];
  const fileSystem = yield* FileSystem.FileSystem;
  const blocks: Array<EffectAcpSchema.ContentBlock> = [];

  if (input.promptCapabilities?.image === true) {
    for (const attachment of input.attachments) {
      if (!isProviderNativeImageAttachment(attachment)) continue;
      const path = input.resolveAttachmentPath(attachment);
      if (path === null) continue;
      const info = yield* fileSystem.stat(path).pipe(Effect.orElseSucceed(() => null));
      if (!info || info.type !== "File") continue;
      const size = Number(info.size);
      if (size <= 0 || size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) continue;
      const bytes = yield* fileSystem
        .stream(path, { bytesToRead: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1 })
        .pipe(
          Stream.runCollect,
          Effect.map((chunks) => Buffer.concat(chunks)),
          Effect.orElseSucceed(() => null),
        );
      if (!bytes || bytes.length === 0 || bytes.length > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
        continue;
      }
      blocks.push({
        type: "image",
        data: bytes.toString("base64"),
        mimeType: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
      });
    }
  }

  if (input.promptCapabilities?.audio === true) {
    const audioBlocks = yield* buildAcpAudioAttachmentBlocks({
      attachments: input.attachments,
      resolveAttachmentPath: input.resolveAttachmentPath,
      decodeVoice: input.decodeVoice,
      includePathLabels: false,
    });
    blocks.push(...audioBlocks);
  }

  return blocks;
});
