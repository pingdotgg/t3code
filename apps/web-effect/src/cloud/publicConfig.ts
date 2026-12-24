import {
  clerkFrontendApiHostnameFromPublishableKey,
  clerkFrontendApiUrlFromPublishableKey,
  relayClerkTokenOptions,
} from "@t3tools/shared/relayAuth";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";

import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import * as UiAtom from "effect/ui/UiAtom";

import { isElectron } from "../lib/desktop.ts";

// Port of apps/web/src/cloud/publicConfig.ts. This app is always served by its own server or the
// desktop app, so it is never the hosted static app.

export interface CloudPublicConfig {
  readonly clerkPublishableKey: string;
  readonly clerkJwtTemplate: string;
  readonly relayUrl: string;
}

const trimNonEmpty = (value: string | undefined) => value?.trim() || null;

interface ConnectSettings {
  readonly clerkPublishableKey: string | undefined;
  readonly clerkJwtTemplate: string | undefined;
  readonly relayUrl: string | undefined;
}

/**
 * The build's T3 Connect identifiers, or the desktop app's when a custom frontend was built
 * without any, so one deployment's Clerk identity and relay always stay together.
 */
export function resolveCloudPublicConfig(
  build: ConnectSettings = {
    clerkPublishableKey: import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined,
    clerkJwtTemplate: import.meta.env.VITE_CLERK_JWT_TEMPLATE as string | undefined,
    relayUrl: import.meta.env.VITE_T3CODE_RELAY_URL as string | undefined,
  },
  bundled: ConnectSettings | null | undefined = typeof window === "undefined"
    ? undefined
    : window.desktopBridge?.connectConfig,
): CloudPublicConfig | null {
  const unset = [build.clerkPublishableKey, build.clerkJwtTemplate, build.relayUrl].every(
    (value) => trimNonEmpty(value) === null,
  );
  const connect = unset && bundled ? bundled : build;
  const clerkPublishableKey = trimNonEmpty(connect.clerkPublishableKey);
  const clerkJwtTemplate = trimNonEmpty(connect.clerkJwtTemplate);
  const relayUrl = normalizeSecureRelayUrl(connect.relayUrl ?? "");
  return clerkPublishableKey && clerkJwtTemplate && relayUrl
    ? { clerkPublishableKey, clerkJwtTemplate, relayUrl }
    : null;
}

/**
 * apps/web's hasCloudPublicConfig: production keys only work on their own HTTPS domain, except in
 * the desktop app, whose Clerk bridge authenticates without cookies.
 */
export function hasCloudPublicConfig(config = resolveCloudPublicConfig()): boolean {
  if (config === null) return false;
  if (
    typeof window === "undefined" ||
    isElectron ||
    !config.clerkPublishableKey.startsWith("pk_live_")
  ) {
    return true;
  }
  try {
    // Custom Frontend API hosts use clerk.<production domain>.
    const domain = clerkFrontendApiHostnameFromPublishableKey(config.clerkPublishableKey).replace(
      /^clerk\./u,
      "",
    );
    const { hostname, protocol, port } = window.location;
    return (
      protocol === "https:" &&
      port === "" &&
      (hostname === domain || hostname.endsWith(`.${domain}`))
    );
  } catch {
    return false;
  }
}

export const relayTokenOptions = (config: CloudPublicConfig) =>
  relayClerkTokenOptions(config.clerkJwtTemplate);

export const clerkFrontendApiUrl = (config: CloudPublicConfig) =>
  clerkFrontendApiUrlFromPublishableKey(config.clerkPublishableKey);

/** Whether this build has T3 Connect, for views; a Play's registry seeds its own value. */
export const cloudConfiguredAtom = Atom.make(() => hasCloudPublicConfig()).pipe(Atom.keepAlive);

export const CloudConfigured = UiAtom.share(cloudConfiguredAtom, {
  name: "CloudConfigured",
  schema: Schema.Boolean,
});
