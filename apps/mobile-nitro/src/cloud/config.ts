// The upstream Nitro trial is not configured to use a Y3 Code cloud service.
export function getNitroCloudConfig(): {
  readonly clerkPublishableKey: string;
  readonly clerkRelayJwtTemplate: string;
  readonly relayUrl: string;
} | null {
  return null;
}
