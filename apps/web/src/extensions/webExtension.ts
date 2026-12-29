/**
 * The app's web extension, from the build or later from a runtime add-on. Read it through
 * `webExtension()` or `useWebExtension()`, never a copy, so a late mode appears without a restart.
 * `@t3tools/extension/web` is the no-op default unless the build named an extension.
 */
import { installedExtension, isBuildExtension } from "@t3tools/contracts/extension";
import { registerWebExtension } from "@t3tools/extension/web";
import { extensionRoutePrefix } from "@t3tools/extension-api";
import { useSyncExternalStore } from "react";
import type {
  ExtensionVisibility,
  ExtensionCatalog,
  ExtensionCommand,
  ExtensionHost,
  ExtensionMode,
  ExtensionRoute,
  ExtensionSettingsSection,
  ExtensionStore,
  RegisterWebExtension,
} from "@t3tools/extension-api/web";

export interface WebExtension {
  readonly id: string;
  readonly mode: ExtensionMode | null;
  readonly commands: ReadonlyArray<ExtensionCommand>;
  readonly settingsSections: ReadonlyArray<ExtensionSettingsSection>;
  readonly catalogs: ReadonlyMap<string, ExtensionCatalog>;
  /** Null when the extension shows everything to everyone. */
  readonly visibility: ((host: ExtensionHost) => ExtensionStore<ExtensionVisibility>) | null;
}

/** Runs `register` for extension `id`; null when it throws or registers nothing usable. */
export function collectWebExtension(id: string, register: RegisterWebExtension): WebExtension {
  let mode: ExtensionMode | null = null;
  let visibility: WebExtension["visibility"] = null;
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
    setVisibility: (next) => {
      visibility = next;
    },
    addTranslations: (locale, catalog) => {
      catalogs.set(locale, { ...catalogs.get(locale), ...catalog });
    },
  });
  return { id, mode, commands, settingsSections, catalogs, visibility };
}

/** The commands the person may use. */
export function visibleExtensionCommands(
  extension: WebExtension | null,
  visible: ExtensionVisibility | null,
): ReadonlyArray<ExtensionCommand> {
  if (extension === null || visible === null) return [];
  return extension.commands.filter((command) => visible.command(command.id));
}

function loadBuildWebExtension(): WebExtension | null {
  const contracts = isBuildExtension() ? installedExtension() : null;
  if (contracts === null) return null;
  try {
    return collectWebExtension(contracts.id, registerWebExtension);
  } catch (error) {
    console.error(`The ${contracts.id} extension's web module failed to register.`, error);
    return null;
  }
}

let current: WebExtension | null = loadBuildWebExtension();
const listeners = new Set<() => void>();

/** The web extension now, or null. */
export const webExtension = (): WebExtension | null => current;

/** Calls `listener` when the web extension changes; returns the unsubscribe. */
export function subscribeWebExtension(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The web extension, re-rendering when a runtime add-on installs one. */
export function useWebExtension(): WebExtension | null {
  return useSyncExternalStore(subscribeWebExtension, webExtension, webExtension);
}

/** Sets the web extension once, from a runtime add-on; a second one is refused. */
export function installWebExtension(extension: WebExtension): boolean {
  if (current !== null) return current === extension;
  current = extension;
  for (const listener of listeners) listener();
  return true;
}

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

/** The extension's route for an app path, when the path is one of its routes. */
export function extensionRouteForPath(
  pathname: string,
  extension: WebExtension | null = current,
): ExtensionRouteMatch | null {
  const parsed = parseExtensionPath(pathname);
  if (parsed === null || extension?.mode == null || parsed.id !== extension.id) return null;
  return matchExtensionRoute(extension.mode.routes, parsed.rest);
}

/** Whether `pathname` is a route the extension offers as a split pane. */
export function isExtensionPanePath(pathname: string): boolean {
  return extensionRouteForPath(pathname)?.route.pane === true;
}

const documentLocale = () =>
  typeof document === "undefined" ? "en" : document.documentElement.lang || "en";

/** A pane's label: the route's own title, else the mode's label. */
export function extensionPaneTitle(
  pathname: string,
  extension: WebExtension | null = current,
): string {
  const match = extensionRouteForPath(pathname, extension);
  const title = match?.route.title?.(match.params);
  if (title !== undefined && title !== "") return title;
  if (extension?.mode == null) return pathname;
  return translateExtensionMessage(extension.catalogs, documentLocale(), extension.mode.label);
}
