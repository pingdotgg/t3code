import {
  AuthPreviewOperateScope,
  type BrowserLinkTarget,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { isPrivateNetworkHost } from "@t3tools/shared/hostClassification";

import { ensureClientSettingsHydrated, getClientSettings } from "~/hooks/useSettings";
import { readEnvironmentScope } from "~/state/session";
import { isPreviewAvailableFor } from "./previewRuntime";
import { isWebUrl } from "./webUrl";

export { isWebUrl };

export interface ResolveLinkTargetInput {
  readonly url: string;
  readonly event: {
    readonly metaKey: boolean;
    readonly ctrlKey: boolean;
    readonly shiftKey?: boolean | undefined;
    readonly altKey?: boolean | undefined;
    readonly button?: number | undefined;
  };
  readonly preference: BrowserLinkTarget;
  readonly canOpenInApp: boolean;
}

/** Whether the preference alone sends the URL to the app, before modifiers and availability. */
export function prefersAppFor(preference: BrowserLinkTarget, url: string): boolean {
  if (preference !== "local") return preference === "app";
  try {
    return isPrivateNetworkHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

export function resolveLinkTarget(input: ResolveLinkTargetInput): "system" | "app" {
  if (
    input.event.metaKey ||
    input.event.ctrlKey ||
    input.event.shiftKey ||
    input.event.altKey ||
    input.event.button === 1
  )
    return "system";
  if (!prefersAppFor(input.preference, input.url)) return "system";
  if (!input.canOpenInApp) return "system";
  if (!isWebUrl(input.url)) return "system";
  return "app";
}

/** Before hydration, the default "system" would ignore a saved "app" link target. */
export async function resolveBrowserLinkTargetPreference(): Promise<BrowserLinkTarget> {
  await ensureClientSettingsHydrated();
  return getClientSettings().browserLinkTarget;
}

export function canOpenLinksInApp(threadRef: ScopedThreadRef | null | undefined): boolean {
  return (
    threadRef != null &&
    readEnvironmentScope(threadRef.environmentId, AuthPreviewOperateScope) &&
    isPreviewAvailableFor(threadRef.environmentId)
  );
}
