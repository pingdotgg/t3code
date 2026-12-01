import { EnvironmentId } from "@t3tools/contracts";
import { isPluginCustomReplyFont, pluginCustomReplyFontKey } from "./pluginReplyFont";
import { useDevicePluginPreferenceValue, usePluginPreferences } from "./usePluginPreference";
import "./pluginAppearance.css";

export function PluginAppearanceBridge() {
  const selectedPalette = useAppearanceSelection("dark-palette");
  const selectedStyle = useAppearanceSelection("shell-style");
  const selectedFont = useAppearanceSelection("reply-font");
  const palette = usePluginPreferences(selectedPalette.environmentId, "darkPalettes")
    .flatMap(({ manifest, value }) =>
      value.map(({ name, colors }) => ({
        key: `${manifest.id}:${name}`,
        colors,
      })),
    )
    .find(({ key }) => key === selectedPalette.key)?.colors;
  const style = usePluginPreferences(selectedStyle.environmentId, "shellStyle").find(
    ({ manifest }) => manifest.id === selectedStyle.key,
  )?.value;
  const fontContributions = usePluginPreferences(selectedFont.environmentId, "replyFonts");
  const customFont = fontContributions.flatMap(({ manifest }) => {
    const prefix = `${pluginCustomReplyFontKey}${manifest.id}:`;
    if (!selectedFont.key.startsWith(prefix)) return [];
    const family = selectedFont.key.slice(prefix.length);
    return isPluginCustomReplyFont(family) ? [`"${family}", ui-serif, Georgia, serif`] : [];
  })[0];
  const font =
    customFont ??
    fontContributions
      .flatMap(({ manifest, value }) =>
        value.map(({ name, family }) => ({
          key: `${manifest.id}:${name}`,
          family,
        })),
      )
      .find(({ key }) => key === selectedFont.key)?.family;
  if (!palette && !style && !font) return null;

  return (
    <style data-plugin-shell={style ? "" : undefined} data-plugin-reply={font ? "" : undefined}>
      {[
        palette &&
          `:root.dark:root {
        --background: ${palette.canvas};
        --app-chrome-background: ${palette.sidebar};
        --raised-fill: linear-gradient(${palette.raised}, ${palette.raised});
        --raised-hover-fill: linear-gradient(${palette.accent}, ${palette.accent});
        --card: ${palette.raised};
        --surface-raised: ${palette.raised};
        --popover: ${palette.popover};
        --message-surface: ${palette.message};
        --sidebar: ${palette.sidebar};
      }
      :root.dark [data-sidebar="sidebar"] {
        --background: ${palette.sidebar};
        --card: ${palette.sidebar};
        --muted: ${palette.muted};
        --accent: ${palette.accent};
        background-color: ${palette.sidebar};
      }`,
        font && `:root { --plugin-reply-font: ${font}; }`,
        style &&
          `:root {
        --plugin-shell-inset: ${style.inset}px;
        --plugin-shell-radius: ${style.radius}px;
        --plugin-shell-material: ${style.lightMaterial};
      }
      :root.dark { --plugin-shell-material: ${style.darkMaterial}; }`,
      ]
        .filter(Boolean)
        .join("\n")}
    </style>
  );
}

function useAppearanceSelection(setting: string) {
  const value = useDevicePluginPreferenceValue(setting);
  const separator = value.indexOf("/");
  if (separator > 0) {
    try {
      return {
        environmentId: EnvironmentId.make(decodeURIComponent(value.slice(0, separator))),
        key: value.slice(separator + 1),
      };
    } catch {
      return { environmentId: null, key: "" };
    }
  }
  return { environmentId: null, key: "" };
}
