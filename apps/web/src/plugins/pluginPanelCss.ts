import type { EnvironmentId, PluginId } from "@t3tools/contracts";

import { sanitizeThemeCss } from "../themeCss";

export function pluginPanelCssKey(environmentId: EnvironmentId, pluginId: PluginId): string {
  return `panel-css:${JSON.stringify([environmentId, pluginId])}`;
}

export function sanitizePanelCss(css: string): string {
  // CSSOM can serialize a literal closing tag in a string. Escape it for the srcdoc's HTML parser.
  return sanitizeThemeCss(css).replace(/<\/style/gi, (tag) => `\\3c ${tag.slice(1)}`);
}
