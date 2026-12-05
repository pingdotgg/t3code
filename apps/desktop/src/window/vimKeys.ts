// A focused composer with vim keys active takes Ctrl keys that the Linux and Windows menu
// would otherwise run first, such as Ctrl+R (redo, not reload). Keyed by webContents id.
const claimedKeysByContents = new Map<number, ReadonlySet<string>>();

export function setVimClaimedKeys(contentsId: number, keys: ReadonlyArray<string>): void {
  if (keys.length === 0) {
    claimedKeysByContents.delete(contentsId);
    return;
  }
  const normalized = new Set<string>();
  for (const key of keys) {
    if (key.length === 1) normalized.add(key.toLowerCase());
  }
  if (normalized.size === 0) claimedKeysByContents.delete(contentsId);
  else claimedKeysByContents.set(contentsId, normalized);
}

export function isVimMenuKeyClaimed(contentsId: number, key: string): boolean {
  return claimedKeysByContents.get(contentsId)?.has(key) ?? false;
}
