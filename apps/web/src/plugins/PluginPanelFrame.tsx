import { readPluginSetting, type ScopedThreadRef } from "@t3tools/contracts";
import DOMPurify from "dompurify";
import { T } from "gt-react";

import type { RightPanelSurface } from "../rightPanelStore";
import { PluginDataPanel } from "./PluginDataPanel";
import { PluginVoicePanel } from "./PluginVoicePanel";
import { pluginPanelCssKey, sanitizePanelCss } from "./pluginPanelCss";
import {
  pluginSettingKey,
  useDevicePluginPreferenceValue,
  useDevicePluginPreferenceValues,
} from "./usePluginPreference";
import { usePluginPresentation } from "./usePluginPresentation";

const PANEL_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

const PANEL_MARKUP = {
  ALLOWED_TAGS: [
    "article",
    "section",
    "header",
    "footer",
    "h1",
    "h2",
    "h3",
    "h4",
    "p",
    "div",
    "span",
    "ul",
    "ol",
    "li",
    "dl",
    "dt",
    "dd",
    "blockquote",
    "code",
    "pre",
    "strong",
    "em",
    "b",
    "i",
    "hr",
    "br",
    "details",
    "summary",
    "table",
    "caption",
    "thead",
    "tbody",
    "tr",
    "th",
    "td",
  ],
  ALLOWED_ATTR: ["colspan", "rowspan", "open", "lang", "dir"],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
};

export function PluginPanelFrame({
  threadRef,
  surface,
}: {
  threadRef: ScopedThreadRef;
  surface: Extract<RightPanelSurface, { kind: "plugin" }>;
}) {
  const cssEnabled =
    useDevicePluginPreferenceValue(pluginPanelCssKey(threadRef.environmentId, surface.pluginId)) ===
    "enabled";
  const plugins = usePluginPresentation(threadRef.environmentId);
  const manifest = plugins.find(
    ({ enabled, manifest }) => enabled && manifest.id === surface.pluginId,
  )?.manifest;
  const panel = manifest?.contributes?.panels?.find(({ id }) => id === surface.panelId);
  const fields = panel && !panel.data ? (manifest?.contributes?.settingsFields ?? []) : [];
  const preferences = useDevicePluginPreferenceValues(
    fields.map((field) => pluginSettingKey(threadRef.environmentId, surface.pluginId, field)),
  );
  if (!panel) {
    return (
      <div className="grid flex-1 place-items-center p-4 text-body text-muted-foreground">
        <T>Unavailable</T>
      </div>
    );
  }
  const panelKey = JSON.stringify([
    threadRef.environmentId,
    threadRef.threadId,
    surface.pluginId,
    panel.id,
  ]);
  if (panel.data === "xai-voice") return <PluginVoicePanel key={panelKey} />;
  if (panel.data) {
    return (
      <PluginDataPanel
        key={panelKey}
        threadRef={threadRef}
        pluginId={surface.pluginId}
        panelId={panel.id}
      />
    );
  }
  const appearance = manifest?.contributes?.appearance;
  const body = document.createElement("div");
  body.append(DOMPurify.sanitize(panel.html ?? "", { ...PANEL_MARKUP, RETURN_DOM_FRAGMENT: true }));
  if (fields.length > 0) {
    const values = new Map(
      fields.map((field, index) => [
        field.id,
        String(readPluginSetting(field, preferences[index] ?? "")),
      ]),
    );
    const text = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let node = text.nextNode(); node !== null; node = text.nextNode()) {
      node.nodeValue = (node.nodeValue ?? "").replace(
        /\{\{setting:([a-z0-9][a-z0-9-]{0,47})\}\}/g,
        (placeholder: string, id: string) => values.get(id) ?? placeholder,
      );
    }
  }
  const html = body.innerHTML;
  const css = cssEnabled && panel.css ? sanitizePanelCss(panel.css) : "";
  const srcDoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PANEL_CSP}"><style>body{color-scheme:light dark;margin:1rem;overflow-wrap:anywhere;font: ${appearance?.fontSize ?? 14}px system-ui;background:${appearance?.background ?? "Canvas"};color:${appearance?.foreground ?? "CanvasText"}}${css}</style></head><body>${html}</body></html>`;
  return (
    <iframe
      className="size-full min-h-0 flex-1 border-0"
      sandbox=""
      referrerPolicy="no-referrer"
      title={panel.name}
      srcDoc={srcDoc}
    />
  );
}
