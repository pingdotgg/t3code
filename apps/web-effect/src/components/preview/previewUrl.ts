import type { ClientSettings } from "@t3tools/contracts/settings";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import {
  isPreviewUrlNormalizationError,
  resolveAddressBarInput,
  resolveSearchUrlTemplate,
} from "@t3tools/shared/preview";
import { msg } from "gt-i18n";

/** What the address bar navigates to: a URL, or a search for anything else; null when empty or unsupported. */
export function normalizePreviewUrl(input: string): string | null {
  if (input.trim().length === 0) return null;
  try {
    return resolveAddressBarInput(input);
  } catch {
    return null;
  }
}

export type AddressBarResult =
  | { readonly _tag: "Empty" }
  | { readonly _tag: "Url"; readonly url: string }
  /** `reason` is a `msg()` for apps/web's "Could not open this address" toast. */
  | { readonly _tag: "Invalid"; readonly reason: string };

/**
 * apps/web's handleSubmitUrl: what the typed text opens, a URL or a search with the user's
 * search engine; `settings` is null until they load, which searches DuckDuckGo.
 */
export function resolveAddressBar(
  input: string,
  settings: Pick<ClientSettings, "browserSearchEngine" | "browserCustomSearchUrl"> | null,
): AddressBarResult {
  if (input.trim().length === 0) return { _tag: "Empty" };
  try {
    return {
      _tag: "Url",
      url: resolveAddressBarInput(
        input,
        settings === null ? undefined : resolveSearchUrlTemplate(settings),
      ),
    };
  } catch (error) {
    return {
      _tag: "Invalid",
      reason: isPreviewUrlNormalizationError(error)
        ? msg("Enter an http or https URL.")
        : msg("An error occurred."),
    };
  }
}

export const snapshotUrl = (snapshot: PreviewSessionSnapshot) =>
  snapshot.navStatus._tag === "Idle" ? "" : snapshot.navStatus.url;

export const snapshotTitle = (snapshot: PreviewSessionSnapshot) =>
  snapshot.navStatus._tag === "Idle" ? "" : snapshot.navStatus.title;

/** A tab's title: the page title, else its host, else nothing. */
export function previewTabTitle(snapshot: PreviewSessionSnapshot): string {
  const title = snapshotTitle(snapshot).trim();
  if (title.length > 0) return title;
  const url = snapshotUrl(snapshot);
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}
