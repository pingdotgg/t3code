export function shouldShowPairingLinkStatusWarning(
  connected: boolean,
  canRead: boolean,
  hasError: boolean,
): boolean {
  return !connected || !canRead || hasError;
}
