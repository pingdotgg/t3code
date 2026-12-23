import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { foldSearchText } from "./path.ts";

export interface ThirdPartyLicenseEntry {
  readonly bundles: ReadonlyArray<string>;
  readonly kind: "custom" | "package";
  readonly license: string;
  readonly name: string;
  readonly noticeText: string;
  readonly sourceUrl: string | null;
  readonly version: string | null;
}

export interface ThirdPartyLicenseManifest {
  readonly schemaVersion: 1;
  readonly entries: ReadonlyArray<ThirdPartyLicenseEntry>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is ReadonlyArray<string> {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function decodeEntry(
  value: unknown,
  index: number,
  resolve: MFunctionType,
): ThirdPartyLicenseEntry {
  if (!isRecord(value)) {
    throw new Error(
      resolve(msg("License entry {number} is not an object.", { number: String(index + 1) })),
    );
  }
  if (
    !isStringArray(value.bundles) ||
    value.bundles.length === 0 ||
    (value.kind !== "custom" && value.kind !== "package") ||
    typeof value.license !== "string" ||
    typeof value.name !== "string" ||
    typeof value.noticeText !== "string" ||
    (value.sourceUrl !== null && !isHttpUrl(value.sourceUrl)) ||
    (value.version !== null && typeof value.version !== "string")
  ) {
    throw new Error(
      resolve(msg("License entry {number} has an invalid shape.", { number: String(index + 1) })),
    );
  }
  return {
    bundles: value.bundles,
    kind: value.kind,
    license: value.license,
    name: value.name,
    noticeText: value.noticeText,
    sourceUrl: value.sourceUrl,
    version: value.version,
  };
}

export function decodeThirdPartyLicenseManifest(
  value: unknown,
  resolve: MFunctionType = mFallback,
): ThirdPartyLicenseManifest {
  if (!isRecord(value) || value.schemaVersion !== 1 || !Array.isArray(value.entries)) {
    throw new Error(resolve(msg("The open-source license manifest has an unsupported format.")));
  }
  const entries = value.entries.map((entry, index) => decodeEntry(entry, index, resolve));
  const entryKeys = new Set<string>();
  for (const entry of entries) {
    const key = thirdPartyLicenseEntryKey(entry);
    if (entryKeys.has(key)) {
      throw new Error(
        resolve(msg("The open-source license manifest contains a duplicate entry: {key}", { key })),
      );
    }
    entryKeys.add(key);
  }
  return {
    schemaVersion: 1,
    entries,
  };
}

export function filterThirdPartyLicenseEntries(
  entries: ReadonlyArray<ThirdPartyLicenseEntry>,
  query: string,
  resolve: MFunctionType = mFallback,
): ReadonlyArray<ThirdPartyLicenseEntry> {
  const terms = foldSearchText(query.trim())
    .split(/\s+/)
    .filter((term) => term.length > 0);
  if (terms.length === 0) return entries;
  return entries.filter((entry) => {
    const searchable = foldSearchText(
      [
        entry.name,
        entry.version,
        entry.license,
        ...entry.bundles,
        formatLicenseBundles(entry.bundles, resolve),
      ]
        .filter((value): value is string => value !== null)
        .join(" "),
    );
    return terms.every((term) => searchable.includes(term));
  });
}

const BUNDLE_LABELS: Readonly<Record<string, string>> = {
  android: "Android",
  assets: msg("Assets"),
  desktop: msg("Desktop"),
  "device-tools": msg("Device tools"),
  ios: "iOS",
  mobile: msg("Mobile"),
  server: msg("Server"),
  web: msg("Web"),
};

export function formatLicenseBundles(
  bundles: ReadonlyArray<string>,
  resolve: MFunctionType = mFallback,
): string {
  return bundles
    .map((bundle) =>
      Object.prototype.hasOwnProperty.call(BUNDLE_LABELS, bundle)
        ? resolve(BUNDLE_LABELS[bundle]!)
        : bundle,
    )
    .join(", ");
}

export function thirdPartyLicenseEntryKey(entry: ThirdPartyLicenseEntry): string {
  return encodeURIComponent(JSON.stringify([entry.kind, entry.name, entry.version]));
}

export function findThirdPartyLicenseEntry(
  entries: ReadonlyArray<ThirdPartyLicenseEntry>,
  key: string,
): ThirdPartyLicenseEntry | undefined {
  return entries.find((entry) => thirdPartyLicenseEntryKey(entry) === key);
}
