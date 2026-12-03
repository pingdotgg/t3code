import type { PreviewSessionSnapshot } from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export function latestBrowserTab(tabs: ReadonlyArray<PreviewSessionSnapshot>) {
  return tabs.reduce<PreviewSessionSnapshot | null>(
    (latest, tab) => (latest === null || tab.updatedAt > latest.updatedAt ? tab : latest),
    null,
  );
}

export function browserTabUrl(tab: PreviewSessionSnapshot) {
  return tab.navStatus._tag === "Idle" ? "" : tab.navStatus.url;
}

export function browserTabTitle(tab: PreviewSessionSnapshot, resolve: MessageResolver = m) {
  if (tab.navStatus._tag === "Idle") return resolve(msg("New tab"));
  if (tab.navStatus.title.trim()) return tab.navStatus.title;
  try {
    return new URL(tab.navStatus.url).host || tab.navStatus.url;
  } catch {
    return tab.navStatus.url;
  }
}

function authorityStartAfterHttpScheme(value: string): number {
  const len = value.length;
  let i = 0;
  while (i < len && value.charCodeAt(i) <= 32) i++;
  if (len - i < 8) return -1;
  if (
    (value.charCodeAt(i) | 32) !== 104 ||
    (value.charCodeAt(i + 1) | 32) !== 116 ||
    (value.charCodeAt(i + 2) | 32) !== 116 ||
    (value.charCodeAt(i + 3) | 32) !== 112
  ) {
    return -1;
  }
  const c4 = value.charCodeAt(i + 4);
  if (c4 === 58) {
    return value.charCodeAt(i + 5) === 47 && value.charCodeAt(i + 6) === 47 ? i + 7 : -1;
  }
  if ((c4 | 32) === 115) {
    return len - i >= 9 &&
      value.charCodeAt(i + 5) === 58 &&
      value.charCodeAt(i + 6) === 47 &&
      value.charCodeAt(i + 7) === 47
      ? i + 8
      : -1;
  }
  return -1;
}

function mightBeLoopbackAuthority(value: string, authorityStart: number): boolean {
  const len = value.length;
  let authorityEnd = authorityStart;
  let hostStart = authorityStart;
  while (authorityEnd < len) {
    const ch = value.charCodeAt(authorityEnd);
    if (ch === 47 || ch === 63 || ch === 35 || ch === 92) break;
    if (ch === 64) hostStart = authorityEnd + 1;
    authorityEnd++;
  }
  while (authorityEnd > hostStart && value.charCodeAt(authorityEnd - 1) <= 32) {
    authorityEnd--;
  }
  if (hostStart >= authorityEnd) return false;

  const first = value.charCodeAt(hostStart);

  // Bracketed IPv6 literal: `[::1]`, `[::]`, or expanded zero/one loopback forms.
  if (first === 91) {
    let i = hostStart + 1;
    while (i < authorityEnd) {
      const ch = value.charCodeAt(i);
      if (ch === 93) {
        return i > hostStart + 1 && (i + 1 === authorityEnd || value.charCodeAt(i + 1) === 58);
      }
      if (ch !== 48 && ch !== 49 && ch !== 58) return false;
      i++;
    }
    return false;
  }

  let hostEnd = hostStart;
  while (hostEnd < authorityEnd && value.charCodeAt(hostEnd) !== 58) hostEnd++;
  const hostLen = hostEnd - hostStart;

  if ((first | 32) === 108) {
    return (
      hostLen === 9 &&
      (value.charCodeAt(hostStart + 1) | 32) === 111 &&
      (value.charCodeAt(hostStart + 2) | 32) === 99 &&
      (value.charCodeAt(hostStart + 3) | 32) === 97 &&
      (value.charCodeAt(hostStart + 4) | 32) === 108 &&
      (value.charCodeAt(hostStart + 5) | 32) === 104 &&
      (value.charCodeAt(hostStart + 6) | 32) === 111 &&
      (value.charCodeAt(hostStart + 7) | 32) === 115 &&
      (value.charCodeAt(hostStart + 8) | 32) === 116
    );
  }

  if (first === 49) {
    return (
      hostLen >= 5 &&
      value.charCodeAt(hostStart + 1) === 50 &&
      value.charCodeAt(hostStart + 2) === 55 &&
      value.charCodeAt(hostStart + 3) === 46
    );
  }

  if (first === 48) {
    for (let i = hostStart + 1; i < hostEnd; i++) {
      const ch = value.charCodeAt(i);
      if (ch !== 48 && ch !== 46) return false;
    }
    return true;
  }

  return false;
}

/** The tab's URL for this device's tunnelled webview, when it is one of the environment's loopback pages. */
export function loopbackUrlForDevice(value: string): string | null {
  const authorityStart = authorityStartAfterHttpScheme(value);
  if (authorityStart < 0 || !mightBeLoopbackAuthority(value, authorityStart)) return null;
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol)) return null;
    // The unspecified address would name this device's own interfaces, so use localhost instead.
    if (url.hostname === "0.0.0.0" || url.hostname === "[::]") url.hostname = "localhost";
    if (!isLoopbackHost(url.hostname)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** The address a local preview loads for `value`: an http(s) URL, or null when it is anything else. */
export function localPreviewUrlForDevice(value: string): string | null {
  const authorityStart = authorityStartAfterHttpScheme(value);
  if (authorityStart < 0) return null;
  if (mightBeLoopbackAuthority(value, authorityStart)) {
    const loopback = loopbackUrlForDevice(value);
    if (loopback !== null) return loopback;
  }
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}
