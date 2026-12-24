import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { VoiceTranscriber } from "./transcription.ts";

export interface VoiceRecording {
  readonly name: string;
  readonly sizeBytes: number;
}

export interface VoiceNamingSource {
  readonly transcriber: VoiceTranscriber;
  readonly canSend: () => boolean;
}

interface PendingRecording extends VoiceRecording {
  readonly discard: () => void;
  /** One multi-model send uses the same recording in every thread it starts. */
  readonly retain: () => void;
  readonly release: () => void;
  readonly transcribe: (signal: AbortSignal) => Promise<string>;
}

// Pending upload ids change when a draft is sent. Only recordings made in this client
// have a live source and a transcriber bound to the original grant.
const recordings = new Map<string, PendingRecording>();

export function retainVoiceRecording(
  file: VoiceRecording,
  uri: string,
  source: VoiceNamingSource,
  remove: (uri: string) => void,
) {
  let users = 0;
  let transcript: Promise<string> | undefined;
  const discard = () => {
    if (recordings.get(file.name) !== entry) return;
    clearTimeout(expiry);
    recordings.delete(file.name);
    try {
      remove(uri);
    } catch {
      // The OS can evict a temporary recording.
    }
  };
  // oxlint-disable-next-line effecttsgo/global-timers -- The recorder owns abandoned drafts outside the Effect runtime.
  const expiry = setTimeout(discard, 5 * 60_000);
  const entry: PendingRecording = {
    ...file,
    discard,
    retain: () => {
      users += 1;
    },
    release: () => {
      users -= 1;
      if (users <= 0) discard();
    },
    transcribe: async (signal) => {
      if (!source.canSend()) return "";
      transcript ??= (async () => {
        const options = { signal, background: true };
        const prepared = await source.transcriber.prepare(options);
        return source.canSend() ? await prepared.transcribe(uri, options) : "";
      })();
      const text = await transcript;
      return source.canSend() ? text : "";
    },
  };
  recordings.get(file.name)?.discard();
  if (recordings.size >= 8) recordings.values().next().value?.discard();
  recordings.set(file.name, entry);
}

export function pendingVoiceRecordings(attachments: ReadonlyArray<ChatAttachment>) {
  return [
    ...new Set(
      attachments.flatMap((file) => {
        if (file.type !== "file" || !file.mimeType.startsWith("audio/")) return [];
        const entry = recordings.get(file.name);
        return entry && entry.sizeBytes === file.sizeBytes ? [entry] : [];
      }),
    ),
  ];
}
