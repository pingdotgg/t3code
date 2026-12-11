/** Device preferences use an environment/thread pair because one device can watch several hosts. */
export function deviceThreadKey(environmentId: string, threadId: string): string {
  return JSON.stringify([environmentId, threadId]);
}

export function withThreadMute(
  keys: ReadonlyArray<string> = [],
  key: string,
  muted: boolean,
): ReadonlyArray<string> {
  if (keys.includes(key) === muted) return keys;
  return muted ? [...keys, key] : keys.filter((entry) => entry !== key);
}
