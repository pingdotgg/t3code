import { pluginAssetResource } from "@t3tools/client-runtime/plugins";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EditorId, EnvironmentId, PluginEditorDescriptor } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { editorIconOptions } from "./components/editorIcons";
import { useTheme } from "./hooks/useTheme";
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

// Keyed by theme, environment, and plugin icon definitions; changes rarely, and each key rasterizes once.
const editorMenuIconsAtom = Atom.family((key: string) =>
  Atom.make((get): ReadonlyMap<EditorId, string> => {
    const parsed = JSON.parse(key) as {
      readonly environmentId: EnvironmentId | null;
      readonly editors: ReadonlyArray<EditorId>;
      readonly pluginEditors: ReadonlyArray<PluginEditorDescriptor>;
    };
    // Render outside the reading component's render pass.
    void Promise.resolve().then(async () => {
      const icons = new Map<EditorId, string>();
      for (const editor of parsed.editors) {
        const icon = await rasterizeEditorIcon(editor, parsed.environmentId, parsed.pluginEditors);
        if (icon !== null) icons.set(editor, icon);
      }
      if (icons.size > 0) get.setSelf(icons);
    });
    return NO_ICONS;
  }).pipe(Atom.keepAlive, Atom.withLabel(`editor-menu-icons:${key}`)),
);

/** PNG data URLs of editor logos for context menus; empty until rendered. */
export function useEditorMenuIcons(
  editors: ReadonlyArray<EditorId>,
  environmentId: EnvironmentId | null = null,
  pluginEditors: ReadonlyArray<PluginEditorDescriptor> = [],
): ReadonlyMap<EditorId, string> {
  const { resolvedTheme } = useTheme();
  return useAtomValue(
    editorMenuIconsAtom(
      JSON.stringify({
        resolvedTheme,
        environmentId,
        editors,
        pluginEditors,
      }),
    ),
  );
}
