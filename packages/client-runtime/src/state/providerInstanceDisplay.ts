import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import {
  defaultInstanceIdForDriver,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  flattenThemeColor,
  themeColorWithAlpha,
  themeColorWithContrast,
} from "@t3tools/shared/mobileTheme";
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
  // Hermes never matches [^\P{P}'’], so a lookahead keeps the apostrophes.
  let words = toWords(label.normalize("NFC").replace(/(?:(?!['’])\p{P})+/gu, " "));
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
 * Siblings sharing a logo can share initials too ("Job Harness · Owen" and "Job Harness · Angel"
 * are both JH), so their badges drop the words they all start with and read OW and AN. Every
 * sibling is assigned at once, reserving each pick, so no two badges end up on the same pair.
 * The default account picks first, so every client gives an account the same letters.
 */
export function resolveProviderInstanceInitials(
  entry: ProviderInstanceInitialsEntry,
  entries: Iterable<ProviderInstanceInitialsEntry>,
): string {
  const initials = providerInstanceInitials(entry.displayName);
  const defaultId = defaultInstanceIdForDriver(entry.driverKind);
  const siblings = Array.from(entries)
    .filter((candidate) => isBadgeSibling(entry, candidate))
    .sort((a, b) => Number(b.instanceId === defaultId) - Number(a.instanceId === defaultId));
  const siblingInitials = siblings.map((sibling) => providerInstanceInitials(sibling.displayName));
  const taken = new Set(siblingInitials);
  for (const [index, sibling] of siblings.entries()) {
    const own = siblingInitials[index]!;
    const group = siblings.filter((_, other) => siblingInitials[other] === own);
    const resolved =
      group.length > 1
        ? (distinguishingInitials(sibling, group).find(
            (candidate) => candidate && !taken.has(candidate),
          ) ?? own)
        : own;
    taken.add(resolved);
    if (sibling.instanceId === entry.instanceId) return resolved;
  }
  return initials;
}

export function normalizeProviderAccentColor(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return /^#[0-9a-fA-F]{6}$/u.test(trimmed) ? trimmed : undefined;
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

/**
 * The ACP registry agent and icon an instance shows, from its settings first. A local command
 * shows neither, even when the snapshot still carries a registry icon.
 */
export function resolveAcpRegistryBranding(
  provider: Pick<ServerProvider, "instanceId" | "driver" | "iconUrl">,
  settings: Partial<Pick<ServerSettings, "providerInstances">> | null | undefined,
): {
  readonly acpRegistryAgentId: string | undefined;
  readonly acpRegistryIconUrl: string | undefined;
} {
  if (provider.driver !== "acpRegistry") {
    return { acpRegistryAgentId: undefined, acpRegistryIconUrl: undefined };
  }
  const providerInstances = settings?.providerInstances;
  const instance =
    providerInstances && Object.hasOwn(providerInstances, provider.instanceId)
      ? providerInstances[provider.instanceId]
      : undefined;
  const config =
    instance?.config !== null && typeof instance?.config === "object"
      ? (instance.config as Readonly<Record<string, unknown>>)
      : null;
  if (config?.source === "local") {
    return { acpRegistryAgentId: undefined, acpRegistryIconUrl: undefined };
  }
  return {
    acpRegistryAgentId: trimmedString(config?.agentId),
    acpRegistryIconUrl: trimmedString(config?.registryIconUrl) ?? (provider.iconUrl || undefined),
  };
}

/**
 * A quiet tint of the account color for a tag, with letters in a deeper (light) or paler (dark)
 * shade of it. The letters keep at least 4.5:1 on the fill for any `#rrggbb` accent. The fill is
 * opaque because the tag covers part of the provider logo.
 */
export function providerAccentTagColors(accentColor: string, appearance: "light" | "dark") {
  // A black or near-black tag would vanish into a dark theme, so its color is lifted first.
  const color =
    appearance === "dark" ? themeColorWithContrast(accentColor, "#111111", 2.5) : accentColor;
  const mix = (amount: number, base: string) =>
    flattenThemeColor(themeColorWithAlpha(color, amount), base);
  const [fill, letters] =
    appearance === "dark"
      ? [mix(0.26, "#111111"), mix(0.5, "#ffffff")]
      : [mix(0.17, "#fcfcfc"), mix(0.52, "#000000")];
  return { fill, letters: themeColorWithContrast(letters, fill) };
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

export interface ProviderInstanceBadge {
  readonly displayName: string;
  readonly accentColor?: string;
  readonly showBadge: boolean;
  readonly initials: string;
}

/** Looks up the badge a model picker or composer draws on one of the server's instances. */
export function createProviderInstanceBadgeResolver(
  config: Pick<ServerConfig, "providers" | "settings"> | null | undefined,
): (instanceId: ProviderInstanceId) => ProviderInstanceBadge | undefined {
  const registryAgentId = (instanceId: ProviderInstanceId) => {
    const configValue = config?.settings?.providerInstances[instanceId]?.config;
    if (configValue === null || typeof configValue !== "object") return undefined;
    const agentId = "agentId" in configValue ? configValue.agentId : undefined;
    return "source" in configValue && configValue.source === "local"
      ? undefined
      : typeof agentId === "string"
        ? agentId.trim() || undefined
        : undefined;
  };
  const badgeEntries = (config?.providers ?? []).map((provider) => ({
    instanceId: provider.instanceId,
    displayName: resolveProviderInstanceDisplayName(provider),
    driverKind: provider.driver,
    enabled: provider.enabled,
    acpRegistryAgentId: registryAgentId(provider.instanceId),
  }));
  return (instanceId) => {
    const snapshot = config?.providers.find((provider) => provider.instanceId === instanceId);
    const instance = config?.settings?.providerInstances[instanceId];
    const driver = snapshot?.driver ?? instance?.driver;
    if (!driver) return undefined;
    const accentColor = normalizeProviderAccentColor(
      snapshot?.accentColor ?? instance?.accentColor,
    );
    const entry = {
      instanceId,
      displayName: resolveProviderInstanceDisplayName({
        instanceId,
        driver,
        displayName: snapshot?.displayName ?? instance?.displayName,
      }),
      driverKind: driver,
      acpRegistryAgentId: registryAgentId(instanceId),
      enabled: snapshot?.enabled ?? instance?.enabled ?? false,
    };
    return {
      displayName: entry.displayName,
      ...(accentColor ? { accentColor } : {}),
      showBadge: shouldShowInstanceBadge({ ...entry, accentColor }, badgeEntries),
      initials: resolveProviderInstanceInitials(entry, badgeEntries),
    };
  };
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
