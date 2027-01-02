import { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { Platform } from "nitro-ui-core";

import { t3Platform } from "../../platform/native.ts";

const KEY = "t3code.voice.audio-grant.v1";
// Both Keychain and cache marker must name the same grant; clearing either revokes it on relaunch.
const MARKER_FILE = "voice-audio-grant-id";

const Grant = Schema.Struct({
  id: Schema.NonEmptyString,
  destination: VoiceTranscriptionDestination,
});
export type VoiceGrant = typeof Grant.Type;
const decodeGrant = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.NullOr(Grant)));

export async function readVoiceGrant(): Promise<VoiceGrant | null> {
  try {
    const raw = t3Platform().getSecureItem(KEY);
    if (!raw) return null;
    const grant = decodeGrant(raw);
    if (!grant) return null;
    const marker = await t3Platform().readCacheFile(MARKER_FILE);
    return marker === grant.id ? grant : null;
  } catch {
    return null;
  }
}

export async function writeVoiceGrant(grant: VoiceGrant | null): Promise<void> {
  try {
    await t3Platform().writeCacheFile(MARKER_FILE, grant?.id ?? "");
  } catch (cause) {
    t3Platform().setSecureItem(KEY, "null");
    // Android hides a failed secure write. Deleting the marker needs no free space and can be checked.
    if (Platform.OS === "android") {
      await t3Platform().removeCacheFiles(MARKER_FILE);
      if (await t3Platform().readCacheFile(MARKER_FILE)) throw cause;
    }
    if (grant) throw cause;
    return;
  }
  try {
    t3Platform().setSecureItem(KEY, JSON.stringify(grant));
  } catch (cause) {
    if (grant) throw cause;
  }
}
