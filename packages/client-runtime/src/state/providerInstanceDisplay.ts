import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import {
  defaultInstanceIdForDriver,
  type ProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { graphemeCutIndex } from "@t3tools/shared/String";

function humanizeSlug(slug: string): string {
  return slug
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

export function resolveProviderInstanceDisplayName(
  snapshot: Pick<ServerProvider, "instanceId" | "driver" | "displayName">,
): string {
  const trimmedSnapshotName = snapshot.displayName?.trim();
  const kindLabel = PROVIDER_DISPLAY_NAMES[snapshot.driver] ?? humanizeSlug(snapshot.driver);
  if (trimmedSnapshotName && trimmedSnapshotName !== kindLabel) return trimmedSnapshotName;
  if (snapshot.instanceId !== defaultInstanceIdForDriver(snapshot.driver)) {
    const humanized = humanizeSlug(snapshot.instanceId);
    if (humanized.length > 0) return humanized;
  }
  return trimmedSnapshotName || kindLabel;
}

// Stripping punctuation from "#️⃣ Work" leaves marks that cannot supply an initial.
const hasVisibleGlyph = (text: string) => /[^\p{M}\u200d]/u.test(text);

/** Whole user-perceived characters: a flag, a joined or skin-toned emoji, or a letter with its marks. */
export function providerInstanceGlyphs(text: string): string[] {
  const characters = Array.from(text);
  const ends = [...characters.keys(), characters.length].filter(
    (end) => end > 0 && (end === characters.length || graphemeCutIndex(characters, end) === end),
  );
  return ends
    .map((end, index) => characters.slice(ends[index - 1] ?? 0, end).join(""))
    .filter(hasVisibleGlyph);
}

function providerInstanceWords(label: string): string[] {
  // Punctuation separates words so "Codex (hub)" reads CH, not C(. An apostrophe
  // inside a word stays ("Theo's Codex" is TC); a quoting one does not
  // ("Codex 'hub'" is CH). A single camel-case word splits at its humps, so
  // "ClaudeProx" is CP, but "ClaudeProx Work" keeps its own words and is CW.
  const toWords = (text: string) =>
    text
      .split(/\s+/u)
      .map((word) => word.replace(/^['’]+|['’]+$/gu, ""))
      .filter(hasVisibleGlyph);
  let words = toWords(label.normalize("NFC").replace(/[^\P{P}'’]+/gu, " "));
  if (words.length === 1) words = toWords(words[0]!.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2"));
  return words;
}

export function providerInstanceInitials(label: string): string {
  const words = providerInstanceWords(label);
  if (words.length === 0) return "";
  if (words.length === 1)
    return providerInstanceGlyphs(words[0]!).slice(0, 2).join("").toUpperCase();
  return words
    .slice(0, 2)
    .map((word) => providerInstanceGlyphs(word)[0]?.toUpperCase() ?? "")
    .join("");
}

type ProviderInstanceInitialsEntry = ProviderInstanceBadgeEntry & {
  readonly instanceId: string;
  readonly displayName: string;
};

/** Pairs that tell one of several same-initials siblings apart, best first. */
function distinguishingInitials(
  entry: ProviderInstanceInitialsEntry,
  group: ReadonlyArray<ProviderInstanceInitialsEntry>,
): string[] {
  const [first = [], ...rest] = group.map((candidate) =>
    providerInstanceWords(candidate.displayName).map((word) => word.toLowerCase()),
  );
  let shared = 0;
  while (shared < first.length && rest.every((words) => words[shared] === first[shared])) shared++;
  const words = providerInstanceWords(entry.displayName);
  const ownWords = words.slice(shared);
  if (shared === 0 || ownWords.length === 0) return [];
  const firstGlyph = (word: string) => providerInstanceGlyphs(word)[0]?.toUpperCase() ?? "";
  return [
    providerInstanceInitials(ownWords.join(" ")),
    firstGlyph(words[0]!) + firstGlyph(ownWords[0]!),
    firstGlyph(words[shared - 1]!) + firstGlyph(ownWords[0]!),
  ];
}

/**
 * Same-logo siblings with the same initials drop the words they all start with, so "Job Harness ·
 * Owen" and "Job Harness · Angel" read OW and AN. Enabled siblings pick first, as if alone, so a
 * disabled account in an old thread never changes or repeats the badge of one in use.
 */
function assignInitials(
  entries: ReadonlyArray<ProviderInstanceInitialsEntry>,
): ReadonlyMap<string, string> {
  const siblings = entries.map((sibling) => ({
    sibling,
    own: providerInstanceInitials(sibling.displayName),
  }));
  const assigned = new Map<string, string>();
  const inUse = new Set<string>();
  for (const enabled of [true, false]) {
    const picking = siblings.filter(({ sibling }) => sibling.enabled === enabled);
    const pool = enabled ? picking : siblings;
    const taken = new Set([...inUse, ...picking.map(({ own }) => own)]);
    for (const { sibling, own } of picking) {
      const group = pool.filter((other) => other.own === own).map((other) => other.sibling);
      let resolved =
        (group.length > 1
          ? distinguishingInitials(sibling, group).find(
              (candidate) => candidate && !taken.has(candidate),
            )
          : undefined) ?? own;
      if (!enabled && inUse.has(resolved)) {
        const firstGlyph = providerInstanceGlyphs(own)[0] ?? "";
        let number = 2;
        while (taken.has(`${firstGlyph}${number}`)) number++;
        resolved = `${firstGlyph}${number}`;
      }
      taken.add(resolved);
      if (enabled) inUse.add(resolved);
      assigned.set(sibling.instanceId, resolved);
    }
  }
  return assigned;
}

export function resolveProviderInstanceInitials(
  entry: ProviderInstanceInitialsEntry,
  entries: Iterable<ProviderInstanceInitialsEntry>,
): string {
  const siblings = Array.from(entries).filter((candidate) => isBadgeSibling(entry, candidate));
  return (
    assignInitials(siblings).get(entry.instanceId) ?? providerInstanceInitials(entry.displayName)
  );
}

export function normalizeProviderAccentColor(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return /^#[0-9a-fA-F]{6}$/u.test(trimmed) ? trimmed : undefined;
}

export function providerAccentForegroundColor(accentColor: string) {
  const linearChannel = (offset: number) => {
    const value = Number.parseInt(accentColor.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance =
    0.2126 * linearChannel(1) + 0.7152 * linearChannel(3) + 0.0722 * linearChannel(5);
  const blackContrast = (luminance + 0.05) / 0.05;
  const whiteContrast = 1.05 / (luminance + 0.05);
  return blackContrast >= whiteContrast ? "#000000" : "#ffffff";
}

/**
 * Size of the initials tab beside a provider logo, in px. Web and mobile both read it so the
 * tab looks the same. The letters stay at 9px or more; smaller text is not readable.
 */
export function providerInstanceTabMetrics(iconSize: number) {
  const large = iconSize >= 18;
  return {
    height: large ? 13 : 12,
    fontSize: large ? 10 : 9,
    paddingHorizontal: 3,
    /** Fixed width in a "corner" slot, so the space kept beside the slot fits any initials. */
    cornerWidth: 22,
    borderRadius: 4,
    /** How far the tab sits over the logo's right edge. */
    overlap: 4,
    /** How far the tab hangs below the logo. */
    drop: 3,
    /** Width of the surface-colored ring that separates the tab from the logo. */
    ring: 1.5,
  } as const;
}

interface ProviderInstanceBadgeEntry {
  readonly driverKind: ProviderDriverKind;
  readonly acpRegistryAgentId?: string | undefined;
  readonly enabled: boolean;
}

/** Instances whose logos look alike, so only their badges tell them apart. */
function isBadgeSibling(entry: ProviderInstanceBadgeEntry, candidate: ProviderInstanceBadgeEntry) {
  if (candidate.driverKind !== entry.driverKind) return false;
  // Historical threads still need to distinguish accounts that are all disabled.
  if (entry.enabled && !candidate.enabled) return false;
  return (
    entry.driverKind !== "acpRegistry" || candidate.acpRegistryAgentId === entry.acpRegistryAgentId
  );
}

export function shouldShowInstanceBadge(
  entry: ProviderInstanceBadgeEntry & { readonly accentColor?: string | undefined },
  entries: Iterable<ProviderInstanceBadgeEntry>,
): boolean {
  if (normalizeProviderAccentColor(entry.accentColor)) return true;
  let sharedProviderCount = 0;
  for (const candidate of entries) {
    if (isBadgeSibling(entry, candidate) && ++sharedProviderCount > 1) return true;
  }
  return false;
}

type BadgeEntry = ProviderInstanceInitialsEntry & { readonly accentColor?: string | undefined };

const badgesByEntries = new WeakMap<object, ReadonlyMap<string, string>>();

/**
 * The initials of every instance that shows a badge, by instance id. Lists show one instance on
 * many rows, so the result is kept for as long as the caller keeps the same `entries`. `order`
 * is the picker's order, when `entries` are not in it: siblings pick their initials in turn.
 */
export function providerInstanceBadges<Entry extends BadgeEntry>(
  entries: { values(): Iterable<Entry> },
  order?: (entries: ReadonlyArray<Entry>) => ReadonlyArray<Entry>,
): ReadonlyMap<string, string> {
  const cached = badgesByEntries.get(entries);
  if (cached) return cached;
  const all = Array.from(entries.values());
  const sameLogo = new Map<string, Entry[]>();
  for (const entry of order ? order(all) : all) {
    const logo =
      entry.driverKind === "acpRegistry"
        ? `acpRegistry:${entry.acpRegistryAgentId ?? ""}`
        : entry.driverKind;
    const siblings = sameLogo.get(logo);
    if (siblings) siblings.push(entry);
    else sameLogo.set(logo, [entry]);
  }
  const badges = new Map<string, string>();
  for (const siblings of sameLogo.values()) {
    const badged = siblings.filter((entry) => shouldShowInstanceBadge(entry, siblings));
    if (badged.length === 0) continue;
    const initials = assignInitials(siblings);
    for (const { instanceId } of badged) badges.set(instanceId, initials.get(instanceId)!);
  }
  badgesByEntries.set(entries, badges);
  return badges;
}

type ProviderReadinessSnapshot = Pick<
  ServerProvider,
  "status" | "installed" | "auth" | "models" | "subProviders" | "modelsRetained"
>;

/**
 * Whether this is the placeholder a provider reports until its first check finishes, which also
 * follows a settings change. It reads as not installed, but nothing is known yet. An ACP Registry
 * agent that is not prepared reports the same fields for good.
 */
export function isProviderCheckPending(
  snapshot: Pick<ServerProvider, "installed" | "status" | "auth">,
): boolean {
  return !snapshot.installed && snapshot.status === "warning" && snapshot.auth.status === "unknown";
}

/** A warning still offers the models of sub-providers that report no problem of their own. */
export function isProviderSnapshotHealthy(snapshot: ProviderReadinessSnapshot): boolean {
  if (snapshot.status === "ready") return true;
  if (snapshot.status !== "warning") return false;
  const usable = new Set(
    snapshot.subProviders?.flatMap((subProvider) =>
      subProvider.unavailableReason === undefined ? [subProvider.name] : [],
    ),
  );
  return snapshot.models.some(
    (model) => model.subProvider !== undefined && usable.has(model.subProvider),
  );
}

/**
 * Whether pickers offer the models of an enabled, available provider. Also true after a check that
 * only failed or ran late: an earlier check's models stay offered.
 */
export function isProviderSnapshotPickerReady(snapshot: ProviderReadinessSnapshot): boolean {
  if (isProviderSnapshotHealthy(snapshot)) return true;
  if (snapshot.subProviders !== undefined) return false;
  if (snapshot.modelsRetained === true) return true;
  // The sign-in was confirmed, so the warning is about something else, such as a late catalog.
  return (
    snapshot.status === "warning" &&
    snapshot.installed &&
    snapshot.auth.status === "authenticated" &&
    snapshot.models.length > 0
  );
}
