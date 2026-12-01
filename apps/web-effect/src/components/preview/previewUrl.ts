import type { PreviewSessionSnapshot } from "@t3tools/contracts";
import { resolveAddressBarInput } from "@t3tools/shared/preview";

/** What the address bar navigates to: a URL, or a search for anything else; null when empty or unsupported. */
export function normalizePreviewUrl(input: string): string | null {
  if (input.trim().length === 0) return null;
  try {
    return resolveAddressBarInput(input);
  } catch {
    return null;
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
