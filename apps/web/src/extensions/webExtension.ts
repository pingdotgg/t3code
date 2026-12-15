/**
 * The build's web extension, collected once at startup (docs/internals/18_extension-slot.md).
 * `@t3tools/extension/web` is the no-op default unless the build named an extension.
 */
import { BUILD_EXTENSION } from "@t3tools/contracts";
import { registerWebExtension } from "@t3tools/extension/web";
import { extensionRoutePrefix } from "@t3tools/extension-api";
import type {
  ExtensionCatalog,
  ExtensionCommand,
  ExtensionMode,
  ExtensionRoute,
  ExtensionSettingsSection,
  RegisterWebExtension,
} from "@t3tools/extension-api/web";

export interface WebExtension {
  readonly id: string;
  readonly mode: ExtensionMode | null;
  readonly commands: ReadonlyArray<ExtensionCommand>;
  readonly settingsSections: ReadonlyArray<ExtensionSettingsSection>;
  readonly catalogs: ReadonlyMap<string, ExtensionCatalog>;
}

/** Runs `register` for extension `id`; null when it throws or registers nothing usable. */
export function collectWebExtension(id: string, register: RegisterWebExtension): WebExtension {
  let mode: ExtensionMode | null = null;
  const commands: Array<ExtensionCommand> = [];
  const settingsSections: Array<ExtensionSettingsSection> = [];
  const catalogs = new Map<string, ExtensionCatalog>();
  register({
    extensionId: id,
    setMode: (next) => {
      mode = next;
    },
    addCommand: (command) => {
      if (!commands.some((existing) => existing.id === command.id)) commands.push(command);
    },
    addSettingsSection: (section) => {
      if (!settingsSections.some((existing) => existing.id === section.id)) {
        settingsSections.push(section);
      }
    },
    addTranslations: (locale, catalog) => {
      catalogs.set(locale, { ...catalogs.get(locale), ...catalog });
    },
  });
  return { id, mode, commands, settingsSections, catalogs };
}

function loadWebExtension(): WebExtension | null {
  if (BUILD_EXTENSION === null) return null;
  try {
    return collectWebExtension(BUILD_EXTENSION.id, registerWebExtension);
  } catch (error) {
    console.error(`The ${BUILD_EXTENSION.id} extension's web module failed to register.`, error);
    return null;
  }
}

export const WEB_EXTENSION: WebExtension | null = loadWebExtension();

/** The current locale's text for `key`, then English, then the key; `{name}` takes `values.name`. */
export function translateExtensionMessage(
  catalogs: ReadonlyMap<string, ExtensionCatalog>,
  locale: string,
  key: string,
  values?: Readonly<Record<string, string | number>>,
): string {
  const language = locale.split("-")[0] ?? locale;
  const template =
    catalogs.get(locale)?.[key] ??
    catalogs.get(language)?.[key] ??
    catalogs.get("en")?.[key] ??
    key;
  if (values === undefined) return template;
  return template.replaceAll(/\{([A-Za-z0-9_]+)\}/gu, (whole, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : whole,
  );
}

export interface ExtensionRouteMatch {
  readonly route: ExtensionRoute;
  readonly params: Readonly<Record<string, string>>;
}

const segmentsOf = (path: string) => path.split("/").filter((segment) => segment !== "");

/**
 * The route for `path` (below `/x/<id>/`). Static segments beat parameters at each position; the
 * first of equal routes wins.
 */
export function matchExtensionRoute(
  routes: ReadonlyArray<ExtensionRoute>,
  path: string,
): ExtensionRouteMatch | null {
  const segments = segmentsOf(path);
  let best: { match: ExtensionRouteMatch; score: ReadonlyArray<number> } | null = null;
  for (const route of routes) {
    const pattern = segmentsOf(route.path);
    if (pattern.length !== segments.length) continue;
    const params: Record<string, string> = {};
    const score: Array<number> = [];
    let matches = true;
    for (const [index, part] of pattern.entries()) {
      const segment = segments[index] ?? "";
      if (part.startsWith("$")) {
        try {
          params[part.slice(1)] = decodeURIComponent(segment);
        } catch {
          matches = false;
          break;
        }
        score.push(0);
      } else if (part === segment) {
        score.push(1);
      } else {
        matches = false;
        break;
      }
    }
    if (!matches) continue;
    // Earlier segments decide: a static segment beats a parameter at the first place they differ.
    const firstDifference = best === null ? -1 : score.findIndex((v, k) => v !== best?.score[k]);
    const better =
      best === null ||
      (firstDifference !== -1 &&
        (score[firstDifference] ?? 0) > (best.score[firstDifference] ?? 0));
    if (better) best = { match: { route, params }, score };
  }
  return best?.match ?? null;
}

/** `/x/<id>/<rest>` split into the extension id and the rest; null for any other path. */
export function parseExtensionPath(
  pathname: string,
): { readonly id: string; readonly rest: string } | null {
  const match = /^\/x\/([^/]+)(?:\/(.*))?$/u.exec(pathname);
  if (match === null || match[1] === undefined) return null;
  return { id: match[1], rest: match[2] ?? "" };
}

/** The extension's home path, or null without a mode. */
export function extensionHomePath(extension: WebExtension | null): string | null {
  return extension?.mode === null || extension === null ? null : extensionRoutePrefix(extension.id);
}

/** The build extension's route for an app path, when the path is one of its routes. */
export function extensionRouteForPath(pathname: string): ExtensionRouteMatch | null {
  const parsed = parseExtensionPath(pathname);
  if (parsed === null || WEB_EXTENSION?.mode == null || parsed.id !== WEB_EXTENSION.id) return null;
  return matchExtensionRoute(WEB_EXTENSION.mode.routes, parsed.rest);
}

/** Whether `pathname` is a route the build extension offers as a split pane. */
export function isExtensionPanePath(pathname: string): boolean {
  return extensionRouteForPath(pathname)?.route.pane === true;
}

const documentLocale = () =>
  typeof document === "undefined" ? "en" : document.documentElement.lang || "en";

/** A pane's label: the route's own title, else the mode's label. */
export function extensionPaneTitle(pathname: string): string {
  const match = extensionRouteForPath(pathname);
  const title = match?.route.title?.(match.params);
  if (title !== undefined && title !== "") return title;
  if (WEB_EXTENSION?.mode == null) return pathname;
  return translateExtensionMessage(
    WEB_EXTENSION.catalogs,
    documentLocale(),
    WEB_EXTENSION.mode.label,
  );
}
