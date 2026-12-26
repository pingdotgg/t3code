import type { EditorId } from "@t3tools/contracts/editor";
import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { editorIconOptions } from "./components/editorIcons";

const ICON_PIXELS = 32;
const SVG_NS = "http://www.w3.org/2000/svg";
const NO_ICONS: ReadonlyMap<EditorId, string> = new Map();

// Logos are styled by Tailwind and the theme, so render them in the document and inline the
// computed paint before rasterizing; native menus only accept bitmaps.
async function rasterizeEditorIcon(editor: EditorId): Promise<string | null> {
  const option = editorIconOptions(navigator.platform).find(({ value }) => value === editor);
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

function getIcons(editorsKey: string): ReadonlyMap<EditorId, string> {
  if (editorsKey === "") return NO_ICONS;
  const ink = observedInk ?? readInk();
  const key = `${ink}|${editorsKey}`;
  const cached = iconCache.get(key);
  if (cached !== undefined) return cacheIcons(key, cached);
  cacheIcons(key, NO_ICONS);
  // Render outside the reading component's render pass.
  void Promise.resolve().then(async () => {
    const icons = new Map<EditorId, string>();
    for (const editor of editorsKey.split(",") as EditorId[]) {
      // A theme switch mid-render would mix inks; the new key renders its own set.
      if (readInk() !== ink) break;
      const icon = await rasterizeEditorIcon(editor);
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
): ReadonlyMap<EditorId, string> {
  const editorsKey = editors.join(",");
  return useSyncExternalStore(
    subscribe,
    () => getIcons(editorsKey),
    () => NO_ICONS,
  );
}
