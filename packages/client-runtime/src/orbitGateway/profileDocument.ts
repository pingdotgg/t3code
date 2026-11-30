/**
 * The sections of an Orbit profile's settings document beyond `workspaces`, and guards for the
 * values a client reads from them. The Gateway checks the envelope and value types only; each
 * client validates the keys it understands and keeps the rest (see sectionMerge.ts).
 */

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };

export const PROFILE_SCHEMA_VERSION = 1;

/** Sections the Gateway accepts in a PATCH, besides `workspaces` (which keeps its own sync). */
export const APPEARANCE_SECTION = "appearance";
export const PANELS_SECTION = "panels";
export const DESKTOP_DEVICE_SECTION = "devices.desktop";
const IPHONE_DEVICE_SECTION = "devices.iphone";

const PROFILE_SECTION_NAMES = [
  "workspaces",
  APPEARANCE_SECTION,
  PANELS_SECTION,
  DESKTOP_DEVICE_SECTION,
  IPHONE_DEVICE_SECTION,
  "sidebarHiddenThreads",
] as const;
export type ProfileSectionName = (typeof PROFILE_SECTION_NAMES)[number];

export type ProfilePanelPlatform = "desktop" | "mobile";

export interface ProfilePanelTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: JsonValue;
}

export interface ProfilePanelEntry {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly previewUrl?: string | null;
  readonly orbitProject?: string | null;
  readonly icon?: string | null;
  readonly needsProject?: boolean;
  readonly platforms?: readonly ProfilePanelPlatform[];
  readonly capabilities?: readonly string[];
  readonly tools?: readonly ProfilePanelTool[];
}

/** Synced Orbit-hosted web panels stored in the profile's `panels` section. */
export interface ProfilePanelsSection {
  readonly schema: number;
  readonly items: readonly ProfilePanelEntry[];
}

export type ProfileThemeAppearance = "light" | "dark";
export type ProfileAppearanceMode = ProfileThemeAppearance | "system";
export type ProfileThemeColors = Readonly<Record<string, string>>;

/** `stock` and `builtin` slots carry the id only; `custom` and `published` carry the resolved palette. */
export type ProfileThemeSlot =
  | { readonly id: string; readonly source: "stock" | "builtin" }
  | {
      readonly id: string;
      readonly name: string;
      readonly source: "custom" | "published";
      readonly appearance: ProfileThemeAppearance;
      readonly colors: ProfileThemeColors;
    };

export interface ProfileCustomTheme {
  readonly id: string;
  readonly name: string;
  readonly appearance: ProfileThemeAppearance;
  readonly colors: ProfileThemeColors;
  readonly variants?: Readonly<Partial<Record<ProfileThemeAppearance, ProfileThemeColors>>>;
  readonly collection?: { readonly id: string; readonly label: string };
}

export interface ProfileAppearance {
  readonly schema: number;
  readonly mode: ProfileAppearanceMode;
  readonly contrast: number;
  readonly themes: {
    readonly light: ProfileThemeSlot;
    readonly dark: ProfileThemeSlot;
  };
  readonly customThemes: readonly ProfileCustomTheme[];
}

/** A device type's settings: a flat key/value map. Unknown keys belong to other builds. */
export interface ProfileDeviceSection {
  readonly schema: number;
  readonly values: JsonObject;
}

/** Limits the Gateway enforces; clients stay under them instead of retrying a 422. */
export const PROFILE_LIMITS = {
  customThemes: 50,
  appearanceBytes: 512 * 1024,
  deviceBytes: 64 * 1024,
  deviceKeys: 128,
  panels: 32,
  panelTools: 32,
  panelsBytes: 128 * 1024,
} as const;

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isThemeAppearance(value: unknown): value is ProfileThemeAppearance {
  return value === "light" || value === "dark";
}

function isColors(value: unknown): value is ProfileThemeColors {
  return isJsonObject(value) && Object.values(value).every((color) => typeof color === "string");
}

function isProfileThemeSlot(value: unknown): value is ProfileThemeSlot {
  if (!isJsonObject(value) || typeof value.id !== "string") return false;
  if (value.source === "stock" || value.source === "builtin") return true;
  return (
    (value.source === "custom" || value.source === "published") &&
    typeof value.name === "string" &&
    isThemeAppearance(value.appearance) &&
    isColors(value.colors)
  );
}

function isProfileCustomTheme(value: unknown): value is ProfileCustomTheme {
  if (!isJsonObject(value)) return false;
  if (typeof value.id !== "string" || typeof value.name !== "string") return false;
  if (!isThemeAppearance(value.appearance) || !isColors(value.colors)) return false;
  if (value.variants !== undefined) {
    if (!isJsonObject(value.variants)) return false;
    for (const [appearance, colors] of Object.entries(value.variants)) {
      if (!isThemeAppearance(appearance) || !isColors(colors)) return false;
    }
  }
  return true;
}

/**
 * The appearance section when it has the shape this client understands, else null. A newer
 * `schema` is accepted: extra keys are ignored here and kept by the merge.
 */
export function parseProfileAppearance(value: unknown): ProfileAppearance | null {
  if (!isJsonObject(value) || typeof value.schema !== "number") return null;
  const { mode, contrast, themes, customThemes } = value;
  if (mode !== "light" && mode !== "dark" && mode !== "system") return null;
  if (typeof contrast !== "number" || !Number.isFinite(contrast)) return null;
  if (
    !isJsonObject(themes) ||
    !isProfileThemeSlot(themes.light) ||
    !isProfileThemeSlot(themes.dark)
  ) {
    return null;
  }
  if (!Array.isArray(customThemes)) return null;
  return {
    schema: value.schema,
    mode,
    contrast,
    themes: { light: themes.light, dark: themes.dark },
    // A malformed library entry is skipped; it must not discard the whole appearance.
    customThemes: customThemes.filter(isProfileCustomTheme),
  };
}

export function parseProfileDeviceSection(value: unknown): ProfileDeviceSection | null {
  if (!isJsonObject(value) || typeof value.schema !== "number" || !isJsonObject(value.values)) {
    return null;
  }
  return { schema: value.schema, values: value.values };
}

const PANEL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const ORBIT_PROJECT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,99}$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function isAllowedPanelUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || /\s/.test(trimmed)) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (!parsed.hostname || parsed.hostname.startsWith(".") || parsed.hostname.endsWith(".")) {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  return parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
}

function parseProfilePanelTool(value: unknown): ProfilePanelTool | null {
  if (!isJsonObject(value) || typeof value.name !== "string") return null;
  const name = value.name.trim();
  if (!name) return null;
  const description = typeof value.description === "string" ? value.description.trim() : undefined;
  const inputSchema =
    value.inputSchema !== undefined && value.inputSchema !== null ? value.inputSchema : undefined;
  return {
    name,
    ...(description ? { description } : {}),
    ...(inputSchema !== undefined ? { inputSchema } : {}),
  };
}

function parseProfilePanelEntry(value: unknown): ProfilePanelEntry | null {
  if (!isJsonObject(value)) return null;
  if (
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    typeof value.url !== "string"
  ) {
    return null;
  }
  const id = value.id.trim();
  const name = value.name.trim();
  if (!PANEL_ID_PATTERN.test(id) || !name || !isAllowedPanelUrl(value.url)) {
    return null;
  }
  const previewUrl =
    typeof value.previewUrl === "string" && isAllowedPanelUrl(value.previewUrl)
      ? value.previewUrl
      : null;
  const orbitProject =
    typeof value.orbitProject === "string" && ORBIT_PROJECT_SLUG_PATTERN.test(value.orbitProject)
      ? value.orbitProject
      : null;
  const icon =
    typeof value.icon === "string" && value.icon.trim().length > 0 ? value.icon.trim() : null;
  const needsProject = typeof value.needsProject === "boolean" ? value.needsProject : false;
  const platforms: ProfilePanelPlatform[] = [];
  if (Array.isArray(value.platforms)) {
    for (const rawPlatform of value.platforms) {
      if (
        (rawPlatform === "desktop" || rawPlatform === "mobile") &&
        !platforms.includes(rawPlatform)
      ) {
        platforms.push(rawPlatform);
      }
    }
  }
  const capabilities: string[] = [];
  if (Array.isArray(value.capabilities)) {
    for (const rawCap of value.capabilities) {
      if (rawCap === "orbit.gateway" && !capabilities.includes(rawCap)) {
        capabilities.push(rawCap);
      }
    }
  }
  const tools: ProfilePanelTool[] = [];
  if (Array.isArray(value.tools)) {
    const seenToolNames = new Set<string>();
    for (const rawTool of value.tools) {
      const parsedTool = parseProfilePanelTool(rawTool);
      if (parsedTool && !seenToolNames.has(parsedTool.name)) {
        seenToolNames.add(parsedTool.name);
        tools.push(parsedTool);
        if (tools.length >= PROFILE_LIMITS.panelTools) break;
      }
    }
  }
  return {
    id,
    name,
    url: value.url,
    ...(previewUrl !== null ? { previewUrl } : {}),
    ...(orbitProject !== null ? { orbitProject } : {}),
    ...(icon !== null ? { icon } : {}),
    needsProject,
    ...(platforms.length > 0 ? { platforms } : {}),
    ...(capabilities.length > 0 ? { capabilities } : {}),
    ...(tools.length > 0 ? { tools } : {}),
  };
}

/** Returns the active route URL for a panel (`previewUrl` when set, else canonical `url`). */
export function effectivePanelUrl(entry: ProfilePanelEntry): string {
  return entry.previewUrl && entry.previewUrl.trim().length > 0 ? entry.previewUrl : entry.url;
}

/**
 * Parses the synced `panels` section of an Orbit profile (`{"schema": 1, "items": [...]}`).
 * Malformed or unsafe entries are skipped rather than discarding the rest of the section.
 */
export function parseProfilePanels(value: unknown): ProfilePanelsSection | null {
  if (!isJsonObject(value) || typeof value.schema !== "number" || !Array.isArray(value.items)) {
    return null;
  }
  const seenIds = new Set<string>();
  const items: ProfilePanelEntry[] = [];
  for (const raw of value.items) {
    const entry = parseProfilePanelEntry(raw);
    if (entry && !seenIds.has(entry.id)) {
      seenIds.add(entry.id);
      items.push(entry);
      if (items.length >= PROFILE_LIMITS.panels) break;
    }
  }
  return { schema: value.schema, items };
}

/** Returns panels enabled for `platform` (panels omitting `platforms` work on both desktop and mobile). */
export function panelsForPlatform(
  section: ProfilePanelsSection | null | undefined,
  platform: ProfilePanelPlatform,
): readonly ProfilePanelEntry[] {
  if (!section) return [];
  return section.items.filter(
    (panel) =>
      !panel.platforms || panel.platforms.length === 0 || panel.platforms.includes(platform),
  );
}
