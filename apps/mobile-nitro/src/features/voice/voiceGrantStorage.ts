import { VoiceTranscriptionDestination } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const KEY = "t3code.voice.audio-grant.v1";
// Both Keychain and cache marker must name the same grant; clearing either revokes it on relaunch.
const MARKER_FILE = "voice-audio-grant-id";

const Grant = Schema.Struct({
  id: Schema.NonEmptyString,
  destination: VoiceTranscriptionDestination,
});
export type VoiceGrant = typeof Grant.Type;
const decodeGrant = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.NullOr(Grant)));

export interface VoiceGrantStore {
  readonly getSecureItem: (key: string) => string | undefined;
  readonly setSecureItem: (key: string, value: string) => void;
  readonly readCacheFile: (path: string) => Promise<string | undefined>;
  readonly writeCacheFile: (path: string, contents: string) => Promise<void>;
}

export function createVoiceGrantStorage(
  getStore: () => VoiceGrantStore | Promise<VoiceGrantStore>,
) {
  let queue: Promise<void> = Promise.resolve();

  function enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = queue.then(run);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function readVoiceGrant(): Promise<VoiceGrant | null> {
    try {
      const store = await getStore();
      const raw = store.getSecureItem(KEY);
      if (!raw) return null;
      const grant = decodeGrant(raw);
      if (!grant) return null;
      const marker = await store.readCacheFile(MARKER_FILE);
      return marker === grant.id ? grant : null;
    } catch {
      return null;
    }
  }

  async function persistVoiceGrant(grant: VoiceGrant | null): Promise<void> {
    const store = await getStore();
    try {
      await store.writeCacheFile(MARKER_FILE, grant?.id ?? "");
    } catch (cause) {
      try {
        store.setSecureItem(KEY, "null");
      } catch {}
      if (grant) throw cause;
      return;
    }
    try {
      store.setSecureItem(KEY, JSON.stringify(grant));
    } catch (cause) {
      if (grant) throw cause;
    }
  }

  return {
    readVoiceGrant: (): Promise<VoiceGrant | null> => enqueue(readVoiceGrant),
    writeVoiceGrant: (grant: VoiceGrant | null): Promise<void> =>
      enqueue(() => persistVoiceGrant(grant)),
  };
}

const defaultStorage = createVoiceGrantStorage(async () => {
  const { t3Platform } = await import("../../platform/native.ts");
  return t3Platform();
});

export const readVoiceGrant = defaultStorage.readVoiceGrant;
export const writeVoiceGrant = defaultStorage.writeVoiceGrant;
