import {
  defaultInstanceIdForDriver,
  type EnvironmentId,
  type InferenceServerSnapshot,
  type InferenceServerStatus,
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  collectLocalUsageModels,
  isLocalUsageModel,
  type ModelTotals,
} from "@t3tools/shared/usageMerge";
import { Atom } from "effect/reactivity";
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
 * Siblings sharing a logo can share initials too ("Job Harness · Owen" and "Job Harness · Angel"
 * are both JH), so their badges drop the words they all start with and read OW and AN. Every
 * sibling is assigned at once, reserving each pick, so no two badges end up on the same pair.
 */
export function resolveProviderInstanceInitials(
  entry: ProviderInstanceInitialsEntry,
  entries: Iterable<ProviderInstanceInitialsEntry>,
): string {
  const initials = providerInstanceInitials(entry.displayName);
  const siblings = Array.from(entries).filter((candidate) => isBadgeSibling(entry, candidate));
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

export const INFERENCE_SERVER_STATUS_LABELS: Readonly<Record<InferenceServerStatus, string>> = {
  checking: "Checking",
  ready: "Ready",
  unreachable: "Unreachable",
  // oxlint-disable-next-line t3code/no-untranslated-copy -- existing server-status English label; no behavior change in this cleanup
  error: "Error",
};

/**
 * Where an instance's models run: "Pi · rtx · Ready" for one linked to a known inference server,
 * "Pi · Local" for one marked local by hand.
 */
export function providerInstanceInferenceLabel(
  displayName: string,
  snapshot: Pick<ServerProvider, "inference" | "inferenceServerId">,
  inferenceServers: ReadonlyArray<InferenceServerSnapshot> | null | undefined,
): string {
  const server =
    snapshot.inferenceServerId === undefined
      ? undefined
      : inferenceServers?.find((candidate) => candidate.id === snapshot.inferenceServerId);
  if (server) {
    const status = server.enabled ? INFERENCE_SERVER_STATUS_LABELS[server.status] : "Disabled";
    const place = ` · ${server.displayName}`;
    const name = displayName.endsWith(place) ? displayName : `${displayName}${place}`;
    return `${name} · ${status}`;
  }
  // oxlint-disable-next-line t3code/no-untranslated-copy -- existing local-provider English label; no behavior change in this cleanup
  return snapshot.inference === "local" ? `${displayName} · Local` : displayName;
}

/** Model keys that run on the user's own servers, from collectLocalUsageModels. */
export type LocalUsageModels = ReadonlySet<string>;

/**
 * How Usage shows a model's cost: "estimate" when the server priced local runs from a price the
 * user set (what the same tokens would cost from an API), "local" for other local models, null
 * for any other model.
 */
export function localUsageModelCost(
  model: Pick<ModelTotals, "model" | "estimatedCostUsd">,
  localModels: LocalUsageModels,
): "local" | "estimate" | null {
  if (model.estimatedCostUsd > 0) return "estimate";
  return isLocalUsageModel(model.model, localModels) ? "local" : null;
}

/** Local models across the environments (ids as a JSON array), for the Usage page of each client. */
export function makeLocalUsageModelsAtom(server: {
  readonly providersValueAtom: (
    id: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<ServerProvider> | null>;
  readonly inferenceServersValueAtom: (
    id: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<InferenceServerSnapshot> | null>;
}) {
  return Atom.family((idsJson: string) =>
    Atom.make((get): LocalUsageModels => {
      const local = new Set<string>();
      for (const id of JSON.parse(idsJson) as EnvironmentId[]) {
        collectLocalUsageModels(
          get(server.providersValueAtom(id)) ?? [],
          get(server.inferenceServersValueAtom(id)) ?? [],
          local,
        );
      }
      return local;
    }).pipe(Atom.withLabel(`local-usage-models:${idsJson}`)),
  );
}

type ProviderReadinessSnapshot = Pick<
  ServerProvider,
  "status" | "installed" | "auth" | "models" | "subProviders" | "modelsRetained"
>;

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
