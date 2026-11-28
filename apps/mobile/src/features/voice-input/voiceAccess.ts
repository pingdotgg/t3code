/** What a connected environment said about its voice service; "unknown" when it could not say. */
export type VoiceAccessAnswer = { readonly url: string } | { readonly url: null } | "unknown";

/** Voice endpoints by environment id: every host runs its own voice service. */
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
 * Where a recording goes. The thread's own environment first: its service then sends the message
 * itself, on the machine that runs the thread. Otherwise any other connected environment with a
 * voice service transcribes it, and the phone sends the words. A known but unconnected service is
 * the last resort: the upload waits for it in the background.
 */
export function pickVoiceEnvironment(
  servers: VoiceServers,
  threadEnvironmentId: string | null,
  connectedEnvironmentIds: ReadonlyArray<string>,
): string | null {
  const connected = connectedEnvironmentIds.filter((id) => servers.has(id));
  if (threadEnvironmentId !== null && connected.includes(threadEnvironmentId)) {
    return threadEnvironmentId;
  }
  if (connected[0] !== undefined) return connected[0];
  if (threadEnvironmentId !== null && servers.has(threadEnvironmentId)) return threadEnvironmentId;
  return servers.keys().next().value ?? null;
}
