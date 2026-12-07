const TAG_HASH_OFFSET_BASIS = 0xcbf29ce484222325n;
const TAG_HASH_PRIME = 0x100000001b3n;
const TAG_HASH_MASK = 0xffffffffffffffffn;

/**
 * One notification tag per thread, shared by in-page and pushed notifications so either
 * replaces the other. Windows drops toast notifications with the 73-character
 * environment/thread tag, so it is a 64-bit FNV-1a hash.
 */
export function threadNotificationTag(environmentId: string, threadId: string): string {
  const key = `${environmentId}:${threadId}`;
  let hash = TAG_HASH_OFFSET_BASIS;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * TAG_HASH_PRIME) & TAG_HASH_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}
