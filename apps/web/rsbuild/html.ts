import type { RsbuildPlugin } from "@rsbuild/core";

import { formatAppDisplayName, resolveWebAppStageLabel } from "../src/branding.logic";
import { hostedAppChannel } from "./publicEnv";

// Stamps index.html's title with the name branding.ts resolves once the app
// loads, so a tab opens on the right channel instead of flashing another's.
// Desktop swaps in its injected branding from an inline script in index.html.
export function pluginHtml(): RsbuildPlugin {
  return {
    name: "t3code:html",
    setup(api) {
      // Rsbuild injects public/favicon.ico and has no switch for it; the templates own their icons.
      api.modifyHTMLTags(({ headTags, bodyTags }) => ({
        headTags: headTags.filter(
          (tag) =>
            tag.tag !== "link" || tag.attrs?.rel !== "icon" || tag.attrs?.href !== "/favicon.ico",
        ),
        bodyTags,
      }));
      api.modifyHTML((html, { environment, filename }) => {
        if (filename !== "index.html") return html;
        const title = formatAppDisplayName({
          baseName: "T3 Code",
          stageLabel: resolveWebAppStageLabel({
            hostedAppChannel,
            development: environment.config.mode !== "production",
          }),
        });
        return html.replace(/<title>[^<]*<\/title>/, `<title>${title}</title>`);
      });
    },
  };
}
