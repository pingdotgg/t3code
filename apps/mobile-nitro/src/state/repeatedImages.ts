type ImageCandidate = {
  readonly kind: string;
  readonly path: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
};

/**
 * Every pick or share copies a photo to a new cache path, so only its bytes tell a repeat apart.
 * Hashes only images whose name, type and size already match one in the draft or batch.
 */
export async function splitRepeatedImages<Incoming extends ImageCandidate>(
  existing: ReadonlyArray<ImageCandidate>,
  incoming: ReadonlyArray<Incoming>,
  digestOf: (path: string) => Promise<string>,
): Promise<{ readonly unique: Incoming[]; readonly repeated: Incoming[] }> {
  const digests = new Map<string, Promise<string>>();
  // An unreadable file never matches, so it stays attached.
  const digest = (path: string) => {
    let pending = digests.get(path);
    if (!pending) {
      pending = digestOf(path).catch(() => `unreadable:${path}`);
      digests.set(path, pending);
    }
    return pending;
  };
  const seen = existing.filter((attachment) => attachment.kind === "image");
  const unique: Incoming[] = [];
  const repeated: Incoming[] = [];
  for (const attachment of incoming) {
    if (attachment.kind !== "image") {
      unique.push(attachment);
      continue;
    }
    const candidates = seen.filter(
      (other) =>
        other.name === attachment.name &&
        other.mimeType === attachment.mimeType &&
        other.sizeBytes === attachment.sizeBytes,
    );
    let isRepeat = false;
    for (const other of candidates) {
      if ((await digest(other.path)) === (await digest(attachment.path))) {
        isRepeat = true;
        break;
      }
    }
    if (isRepeat) {
      repeated.push(attachment);
    } else {
      unique.push(attachment);
      seen.push(attachment);
    }
  }
  return { unique, repeated };
}
