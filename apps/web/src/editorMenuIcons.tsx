import type { EditorId } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { editorIconOptions } from "./components/editorIcons";
import { subscribeRenderedAppearance } from "./hooks/useTheme";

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

const cache = new Map<string, ReadonlyMap<EditorId, string>>();
const listeners = new Set<() => void>();
let inkKey: string | undefined;
let watch: [() => void, MutationObserver] | undefined;
const readInkKey = () => {
  if (typeof document === "undefined") return "light";
  const s = getComputedStyle(document.documentElement);
  return `${document.documentElement.classList.contains("dark") ? "dark" : "light"}|${s.getPropertyValue("--foreground")}|${s.getPropertyValue("--muted-foreground")}|${s.getPropertyValue("--background")}|${s.getPropertyValue("--appearance-contrast-base")}|${s.getPropertyValue("--appearance-contrast-boost")}`;
};
const sync = () => {
  const next = readInkKey();
  if (next === inkKey) return;
  inkKey = next;
  for (const l of listeners) l();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  if (!watch && typeof document !== "undefined") {
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, { attributeFilter: ["class", "style", "data-theme-id"] });
    watch = [subscribeRenderedAppearance(sync), obs];
    inkKey = readInkKey();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size || !watch) return;
    watch[0]();
    watch[1].disconnect();
    watch = inkKey = undefined;
  };
};
const setCache = (key: string, value: ReadonlyMap<EditorId, string>) => {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > 8) cache.delete(cache.keys().next().value ?? "");
  return value;
};
const getSnapshot = (editorsKey: string) => {
  if (!editorsKey) return NO_ICONS;
  const activeInk = inkKey ?? readInkKey();
  const key = `${activeInk}|${editorsKey}`;
  const hit = cache.get(key);
  if (hit) return setCache(key, hit);
  setCache(key, NO_ICONS);
  void Promise.resolve().then(async () => {
    const dropStale = () => {
      if (cache.get(key) === NO_ICONS) cache.delete(key);
    };
    const icons = new Map<EditorId, string>();
    for (const editor of editorsKey.split(",") as EditorId[]) {
      if (readInkKey() !== activeInk) return dropStale();
      const icon = await rasterizeEditorIcon(editor);
      if (icon !== null) icons.set(editor, icon);
    }
    if (readInkKey() !== activeInk) return dropStale();
    setCache(key, icons.size ? icons : NO_ICONS);
    if (icons.size) for (const l of listeners) l();
  });
  return NO_ICONS;
};

/** PNG data URLs of editor logos for context menus; empty until rendered. */
export function useEditorMenuIcons(
  editors: ReadonlyArray<EditorId>,
): ReadonlyMap<EditorId, string> {
  const editorsKey = editors.join(",");
  return useSyncExternalStore(
    subscribe,
    () => getSnapshot(editorsKey),
    () => NO_ICONS,
  );
}
