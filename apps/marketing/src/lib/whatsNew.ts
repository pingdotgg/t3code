import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import {
  decodeWhatsNewEntry,
  WHATS_NEW_BUDGETS,
  type WhatsNewManifest,
} from "@t3tools/shared/whatsNew";

import { RELEASES_URL } from "./releases";

/** Older entries stay in the repo; clients only need the releases a recent updater skipped. */
const SERVED_ENTRIES = 10;
const PUBLIC_DIR = NodeURL.fileURLToPath(new URL("../../public/", import.meta.url));

/** MP4 duration from the `mvhd` box; null when the file has none. */
function mp4DurationSeconds(bytes: Uint8Array): number | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 4; index + 4 <= bytes.length - 24; index += 1) {
    if (
      bytes[index] !== 0x6d ||
      bytes[index + 1] !== 0x76 ||
      bytes[index + 2] !== 0x68 ||
      bytes[index + 3] !== 0x64
    ) {
      continue;
    }
    const version = bytes[index + 4];
    if (version === 1) {
      const timescale = view.getUint32(index + 24);
      return timescale ? Number(view.getBigUint64(index + 28)) / timescale : null;
    }
    const timescale = view.getUint32(index + 16);
    return timescale ? view.getUint32(index + 20) / timescale : null;
  }
  return null;
}

/** Fails the build when an asset is remote, missing, or over budget. */
function checkAsset(
  version: string,
  src: string,
  kind: "banner" | "image" | "video" | "poster",
): void {
  // Remote files could change after the build, so their size and length cannot be held to budget.
  if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(src)) {
    throw new Error(`whats-new ${version}: ${src} must be a file under apps/marketing/public`);
  }
  const path = `${PUBLIC_DIR}${src.replace(/^\//, "")}`;
  const bytes = NodeFS.statSync(path).size;
  const limit =
    kind === "video"
      ? WHATS_NEW_BUDGETS.videoBytes
      : kind === "banner"
        ? WHATS_NEW_BUDGETS.bannerBytes
        : WHATS_NEW_BUDGETS.imageBytes;
  if (bytes > limit) {
    throw new Error(`whats-new ${version}: ${src} is ${bytes} bytes, over the ${limit} budget`);
  }
  if (kind !== "video") return;
  const seconds = mp4DurationSeconds(NodeFS.readFileSync(path));
  if (seconds === null || seconds > WHATS_NEW_BUDGETS.videoSeconds) {
    throw new Error(
      `whats-new ${version}: ${src} must be an MP4 of at most ${WHATS_NEW_BUDGETS.videoSeconds}s`,
    );
  }
}

export function buildWhatsNewManifest(modules: Record<string, unknown>): WhatsNewManifest {
  const entries = Object.entries(modules)
    .map(([path, module]) => {
      const entry = decodeWhatsNewEntry((module as { default?: unknown }).default ?? module);
      if (parseSemver(entry.version)?.prerelease.length !== 0) {
        throw new Error(`whats-new ${path}: only stable versions get an entry`);
      }
      if (entry.banner) checkAsset(entry.version, entry.banner.src, "banner");
      for (const { media } of entry.highlights) {
        if (!media) continue;
        checkAsset(entry.version, media.src, media.kind);
        if (media.poster) checkAsset(entry.version, media.poster, "poster");
      }
      return entry;
    })
    .sort((left, right) => compareSemverVersions(right.version, left.version))
    .slice(0, SERVED_ENTRIES);
  const manifest: WhatsNewManifest = { schemaVersion: 1, releasesUrl: RELEASES_URL, entries };
  const bytes = new TextEncoder().encode(JSON.stringify(manifest)).byteLength;
  if (bytes > WHATS_NEW_BUDGETS.manifestBytes) {
    throw new Error(
      `whats-new.json is ${bytes} bytes, over the ${WHATS_NEW_BUDGETS.manifestBytes} budget`,
    );
  }
  return manifest;
}
