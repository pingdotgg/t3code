/** What a connected environment said about its voice service; "unknown" when it could not say. */
export type VoiceAccessAnswer = { readonly url: string } | { readonly url: null } | "unknown";

/**
 * The gils-voice Worker, kept among the voice servers under this id. It transcribes without any
 * host, so it goes first; it never sends into a thread, so the phone sends its words.
 */
export const CLOUD_VOICE_ID = "cloud";

/** Voice endpoints by environment id (plus the cloud): every host runs its own voice service. */
export type VoiceServers = ReadonlyMap<string, string>;

/**
 * Records one environment's answer. A failed lookup changes nothing, so a flaky connection never
 * drops a working service; only the environment itself can take its offer back.
 */
export function updateVoiceServers(
  current: VoiceServers,
  environmentId: string,
  answer: VoiceAccessAnswer,
): VoiceServers {
  if (answer === "unknown") return current;
  if (answer.url === null) {
    if (!current.has(environmentId)) return current;
    const next = new Map(current);
    next.delete(environmentId);
    return next;
  }
  if (current.get(environmentId) === answer.url) return current;
  return new Map(current).set(environmentId, answer.url);
}

/**
 * Where a recording goes: the cloud first, and the hosts when it refuses one (see the outbox).
 * Then the thread's own environment, whose service sends the message itself; then any connected
 * one, and the phone sends the words; a known but unconnected service last, uploading later.
 */
export function pickVoiceEnvironment(
  servers: VoiceServers,
  threadEnvironmentId: string | null,
  connectedEnvironmentIds: ReadonlyArray<string>,
): string | null {
  if (servers.has(CLOUD_VOICE_ID)) return CLOUD_VOICE_ID;
  const connected = connectedEnvironmentIds.filter((id) => servers.has(id));
  if (threadEnvironmentId !== null && connected.includes(threadEnvironmentId)) {
    return threadEnvironmentId;
  }
  if (connected[0] !== undefined) return connected[0];
  if (threadEnvironmentId !== null && servers.has(threadEnvironmentId)) return threadEnvironmentId;
  return servers.keys().next().value ?? null;
}
