import { pluginAssetResource } from "@t3tools/client-runtime/plugins";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EditorId, EnvironmentId, PluginEditorDescriptor } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { editorIconOptions } from "./components/editorIcons";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { assetEnvironment } from "./state/assets";
import { environmentSession } from "./state/session";

const ICON_PIXELS = 32;
const SVG_NS = "http://www.w3.org/2000/svg";
const NO_ICONS: ReadonlyMap<EditorId, string> = new Map();

async function rasterizeImageUrl(url: string): Promise<string | null> {
  try {
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = ICON_PIXELS;
    canvas.height = ICON_PIXELS;
    const context = canvas.getContext("2d");
    if (context === null) return null;
    context.drawImage(image, 0, 0, ICON_PIXELS, ICON_PIXELS);
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}

async function resolvePluginMenuIconUrl(
  environmentId: EnvironmentId,
  pluginEditor: PluginEditorDescriptor,
): Promise<string | null> {
  if (pluginEditor.iconRelativePath === undefined) return null;
  const connection = appAtomRegistry.get(
    environmentSession.preparedConnectionValueAtom(environmentId),
  );
  if (connection._tag === "None") return null;
  const minted = await executeAtomQuery(
    appAtomRegistry,
    assetEnvironment.createUrl({
      environmentId,
      input: {
        resource: pluginAssetResource(pluginEditor.pluginId, pluginEditor.iconRelativePath),
      },
    }),
    { label: "plugin editor icon", reportFailure: false },
  );
  if (minted._tag !== "Success") return null;
  const resolved = resolveAssetUrl(connection.value.httpBaseUrl, minted.value.relativeUrl);
  if (resolved === null) return null;
  return rasterizeImageUrl(resolved);
}

// Logos are styled by Tailwind and the theme, so render them in the document and inline the
// computed paint before rasterizing; native menus only accept bitmaps.
async function rasterizeEditorIcon(
  editor: EditorId,
  environmentId: EnvironmentId | null,
  pluginEditors: ReadonlyArray<PluginEditorDescriptor>,
): Promise<string | null> {
  const pluginEditor = pluginEditors.find((candidate) => candidate.id === editor);
  if (environmentId !== null && pluginEditor?.iconRelativePath !== undefined) {
    const custom = await resolvePluginMenuIconUrl(environmentId, pluginEditor);
    if (custom !== null) return custom;
  }
  const option = editorIconOptions(navigator.platform, pluginEditors).find(
    ({ value }) => value === editor,
  );
  if (option === undefined) return null;
  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = "position:fixed;left:-10000px;top:0;width:16px;height:16px;";
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <option.Icon
          className={
            option.kind === "brand" ? "size-4 text-foreground" : "size-4 text-muted-foreground"
          }
        />,
      ),
    );
    const svg = host.querySelector("svg");
    if (svg === null) return null;
    const clone = svg.cloneNode(true) as SVGSVGElement;
    const sources = [svg, ...svg.querySelectorAll("*")];
    const targets = [clone, ...clone.querySelectorAll("*")];
    sources.forEach((source, index) => {
      const computed = getComputedStyle(source);
      const target = targets[index];
      target?.setAttribute(
        "style",
        `${target.getAttribute("style") ?? ""};fill:${computed.fill};stroke:${computed.stroke}`,
      );
    });
    clone.removeAttribute("class");
    clone.setAttribute("xmlns", SVG_NS);
    clone.setAttribute("width", String(ICON_PIXELS));
    clone.setAttribute("height", String(ICON_PIXELS));
    const image = new Image();
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(clone))}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = ICON_PIXELS;
    canvas.height = ICON_PIXELS;
    const context = canvas.getContext("2d");
    if (context === null) return null;
    context.drawImage(image, 0, 0, ICON_PIXELS, ICON_PIXELS);
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  } finally {
    root.unmount();
    host.remove();
  }
}

const MAX_CACHED_ICON_SETS = 8;
const iconCache = new Map<string, ReadonlyMap<EditorId, string>>();
const listeners = new Set<() => void>();
let observedInk: string | undefined;
let rootObserver: MutationObserver | undefined;

// Theme previews, palettes and contrast all paint through the root's class, style and
// data-theme-id, so the rendered ink (not the saved light/dark mode) keys the cache.
function readInk(): string {
  if (typeof document === "undefined") return "light";
  const root = document.documentElement;
  const style = getComputedStyle(root);
  return [
    root.classList.contains("dark") ? "dark" : "light",
    ...[
      "--foreground",
      "--muted-foreground",
      "--background",
      "--appearance-contrast-base",
      "--appearance-contrast-boost",
    ].map((variable) => style.getPropertyValue(variable)),
  ].join("|");
}

function notify() {
  for (const listener of listeners) listener();
}

function syncInk() {
  const ink = readInk();
  if (ink === observedInk) return;
  observedInk = ink;
  notify();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (rootObserver === undefined && typeof document !== "undefined") {
    rootObserver = new MutationObserver(syncInk);
    rootObserver.observe(document.documentElement, {
      attributeFilter: ["class", "style", "data-theme-id"],
    });
    observedInk = readInk();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    rootObserver?.disconnect();
    rootObserver = undefined;
    observedInk = undefined;
  };
}

function cacheIcons(key: string, icons: ReadonlyMap<EditorId, string>) {
  iconCache.delete(key);
  iconCache.set(key, icons);
  for (const oldest of iconCache.keys()) {
    if (iconCache.size <= MAX_CACHED_ICON_SETS) break;
    iconCache.delete(oldest);
  }
  return icons;
}

function getIcons(
  editorsKey: string,
  environmentId: EnvironmentId | null,
  pluginEditors: ReadonlyArray<PluginEditorDescriptor>,
  pluginKey: string,
): ReadonlyMap<EditorId, string> {
  if (editorsKey === "") return NO_ICONS;
  const ink = observedInk ?? readInk();
  const key = `${ink}|${environmentId ?? ""}|${pluginKey}|${editorsKey}`;
  const cached = iconCache.get(key);
  if (cached !== undefined) return cacheIcons(key, cached);
  cacheIcons(key, NO_ICONS);
  // Render outside the reading component's render pass.
  void Promise.resolve().then(async () => {
    const icons = new Map<EditorId, string>();
    for (const editor of editorsKey.split(",") as EditorId[]) {
      // A theme switch mid-render would mix inks; the new key renders its own set.
      if (readInk() !== ink) break;
      const icon = await rasterizeEditorIcon(editor, environmentId, pluginEditors);
      if (icon !== null) icons.set(editor, icon);
    }
    if (readInk() !== ink) {
      if (iconCache.get(key) === NO_ICONS) iconCache.delete(key);
      return;
    }
    cacheIcons(key, icons.size > 0 ? icons : NO_ICONS);
    if (icons.size > 0) notify();
  });
  return NO_ICONS;
}

/** PNG data URLs of editor logos for context menus; empty until rendered. */
export function useEditorMenuIcons(
  editors: ReadonlyArray<EditorId>,
  environmentId: EnvironmentId | null = null,
  pluginEditors: ReadonlyArray<PluginEditorDescriptor> = [],
): ReadonlyMap<EditorId, string> {
  const editorsKey = editors.join(",");
  const pluginKey = pluginEditors
    .map((editor) => `${editor.pluginId}:${editor.id}:${editor.iconRelativePath ?? ""}`)
    .join(",");
  return useSyncExternalStore(
    subscribe,
    () => getIcons(editorsKey, environmentId, pluginEditors, pluginKey),
    () => NO_ICONS,
  );
}
