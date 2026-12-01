import type { Translation } from "gt-i18n/types";

export interface CustomLanguage {
  readonly locale: string;
  readonly name: string;
  readonly messages: Record<string, Translation>;
  readonly total: number;
  readonly desktopMessages?: Record<string, string>;
}

export const MAX_LANGUAGE_FILE_BYTES = 2 * 1024 * 1024;

export function resetGTLocaleRegistry(): void {
  // GT 11 keeps the first config and cache. Drop those two slots before reinitializing.
  const registry = (
    globalThis as typeof globalThis & {
      __generaltranslation?: { i18n?: { i18nConfig?: unknown; i18nCache?: unknown } };
    }
  ).__generaltranslation?.i18n;
  if (!registry) return;
  delete registry.i18nConfig;
  delete registry.i18nCache;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Keep the source's tags and variable references. Translated siblings can be reordered.
function matchesSource(value: unknown, source: unknown): boolean {
  if (typeof source === "string") return typeof value === "string" && value.trim() !== "";
  if (Array.isArray(source)) {
    if (!Array.isArray(value)) return false;
    const nodes = source.filter((entry) => typeof entry !== "string");
    for (const entry of value) {
      if (typeof entry === "string") continue;
      const index = nodes.findIndex((node) => matchesSource(entry, node));
      if (index < 0) return false;
      nodes.splice(index, 1);
    }
    return nodes.length === 0;
  }
  if (!isRecord(source)) return value === source;
  return (
    isRecord(value) &&
    Object.keys(source).length === Object.keys(value).length &&
    Object.entries(source).every(
      ([key, child]) =>
        Object.hasOwn(value, key) &&
        (key === "c"
          ? matchesSource(value[key], child)
          : key === "d" && isRecord(child) && isRecord(value[key])
            ? matchesBranchData(value[key], child)
            : value[key] === child),
    )
  );
}

function matchesBranchData(
  value: Record<string, unknown>,
  source: Record<string, unknown>,
): boolean {
  const branches = source.b;
  const translated = value.b;
  return (
    Object.keys(source).length === Object.keys(value).length &&
    Object.entries(source).every(([key, child]) => key === "b" || value[key] === child) &&
    isRecord(branches) &&
    isRecord(translated) &&
    Object.keys(branches).length === Object.keys(translated).length &&
    Object.entries(branches).every(
      ([key, child]) => Object.hasOwn(translated, key) && matchesSource(translated[key], child),
    )
  );
}

function readLocale(value: unknown, supportedLocales: readonly string[]): string | undefined {
  if (typeof value !== "string") return;
  try {
    const locale = new Intl.Locale(value);
    if (
      locale.baseName === locale.toString() &&
      locale.language !== "en" &&
      !supportedLocales.includes(locale.baseName)
    ) {
      return locale.baseName;
    }
  } catch {
    return;
  }
}

export function parseCustomLanguage(
  text: string,
  source: Record<string, unknown>,
  supportedLocales: readonly string[],
  surface: "web" | "mobile",
): CustomLanguage | undefined {
  const file: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
  if (!isRecord(file) || typeof file.name !== "string") return;
  const locale = readLocale(file.locale, supportedLocales);
  const catalog = surface === "mobile" ? (file.mobileMessages ?? file.messages) : file.messages;
  const name = file.name.trim();
  if (!locale || !name || name.length > 80 || !isRecord(catalog)) return;

  const messages = Object.fromEntries(
    Object.entries(catalog).filter(([id, value]) => {
      if (!/^[a-f0-9]{16}$/.test(id)) return false;
      return Object.hasOwn(source, id) && matchesSource(value, source[id]);
    }),
  ) as CustomLanguage["messages"];
  if (Object.keys(messages).length === 0) return;
  const desktop =
    surface === "web" && isRecord(file.desktopMessages)
      ? Object.entries(file.desktopMessages).filter(
          (entry): entry is [string, string] =>
            /^[a-f0-9]{16}$/.test(entry[0]) &&
            typeof entry[1] === "string" &&
            entry[1].trim() !== "",
        )
      : [];
  const desktopMessages = Object.fromEntries(desktop);
  if (JSON.stringify(desktopMessages).length > 128 * 1024) return;
  return { locale, name, messages, total: Object.keys(source).length, desktopMessages };
}
