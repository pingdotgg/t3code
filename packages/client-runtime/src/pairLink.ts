/**
 * The pairing URL of an app-relative pair link (`pair?pairingUrl=…`, the link `t3 pair` prints),
 * or null. Only the pairing URL counts: a pair link never carries the form's `autoConnect` flag.
 */
export function pairLinkPairingUrl(appPath: string): string | null {
  const match = /^\/?pair\/?(?:\?([^#]*))?(?:#.*)?$/.exec(appPath);
  if (!match) return null;
  return new URLSearchParams(match[1] ?? "").get("pairingUrl")?.trim() || null;
}
