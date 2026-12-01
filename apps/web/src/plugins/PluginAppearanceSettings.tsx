import type { EnvironmentId, PluginId, PluginInstallation } from "@t3tools/contracts";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { T, useGT } from "gt-react";
import { useId } from "react";
import { Switch } from "../components/ui/switch";
import { pluginPanelCssKey } from "./pluginPanelCss";

import { Input } from "../components/ui/input";
import { isPluginCustomReplyFont, pluginCustomReplyFontKey } from "./pluginReplyFont";

import { useDevicePluginPreference, usePluginPreferences } from "./usePluginPreference";

export function PluginAppearanceSettings({
  environmentId,
  installed,
}: {
  environmentId: EnvironmentId;
  installed: readonly PluginInstallation[];
}) {
  const gt = useGT();
  const palettes = usePluginPreferences(environmentId, "darkPalettes").flatMap(
    ({ manifest, value }) => value.map(({ name }) => ({ key: `${manifest.id}:${name}`, name })),
  );
  const styles = usePluginPreferences(environmentId, "shellStyle").map(({ manifest }) => ({
    key: manifest.id,
    name: manifest.name,
  }));
  const fontContributions = usePluginPreferences(environmentId, "replyFonts");
  const fonts = fontContributions.flatMap(({ manifest, value }) =>
    value.map(({ name }) => ({ key: `${manifest.id}:${name}`, name })),
  );
  const cssPlugins = installed.filter(
    ({ enabled, manifest }) => enabled && manifest.contributes?.panels?.some((panel) => panel.css),
  );
  if (!palettes.length && !styles.length && !fonts.length && !cssPlugins.length) return null;

  return (
    <fieldset className="space-y-2 px-3 py-2">
      <legend className="text-label">
        <T>Plugin appearance on this device</T>
      </legend>
      <AppearanceSelect
        environmentId={environmentId}
        setting="dark-palette"
        label={gt("Dark palette")}
        options={palettes}
      />
      <AppearanceSelect
        environmentId={environmentId}
        setting="shell-style"
        label={gt("Interface style")}
        options={styles}
      />
      <AppearanceSelect
        environmentId={environmentId}
        setting="reply-font"
        label={gt("Assistant reply font")}
        options={fonts}
      />
      {fontContributions[0] ? (
        <CustomReplyFont
          key={environmentId}
          environmentId={environmentId}
          pluginId={fontContributions[0].manifest.id}
        />
      ) : null}
      {cssPlugins.map(({ manifest }) => (
        <PluginCssSwitch
          key={manifest.id}
          environmentId={environmentId}
          pluginId={manifest.id}
          name={manifest.name}
        />
      ))}
    </fieldset>
  );
}

function AppearanceSelect({
  environmentId,
  setting,
  label,
  options,
}: {
  environmentId: EnvironmentId;
  setting: string;
  label: string;
  options: readonly { key: string; name: string }[];
}) {
  const gt = useGT();
  const [selected, setSelected] = useDevicePluginPreference(setting);
  if (!options.length) return null;
  const prefix = `${encodeURIComponent(environmentId)}/`;
  const activeKey = selected.startsWith(prefix) ? selected.slice(prefix.length) : "";
  const customFamily =
    setting === "reply-font" && activeKey.startsWith(pluginCustomReplyFontKey)
      ? activeKey.slice(activeKey.lastIndexOf(":") + 1)
      : "";
  const customOption = isPluginCustomReplyFont(customFamily)
    ? [{ key: activeKey, name: customFamily }]
    : [];
  const choices = [{ key: "", name: gt("Use app default") }, ...options, ...customOption];
  const active = choices.find(({ key }) => key === activeKey);
  return (
    <div className="flex items-center justify-between gap-2 text-body">
      <span>{label}</span>
      <Select
        items={choices.map(({ key, name }) => ({ value: key, label: name }))}
        value={active?.key ?? ""}
        onValueChange={(value) => {
          if (value) setSelected(`${prefix}${value}`);
          else if (selected.startsWith(prefix)) setSelected("");
        }}
      >
        <SelectTrigger className="w-auto" size="xs" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {choices.map(({ key, name }) => (
            <SelectItem key={key} value={key}>
              {name}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

function CustomReplyFont({
  environmentId,
  pluginId,
}: {
  environmentId: EnvironmentId;
  pluginId: PluginId;
}) {
  const [selected, setSelected] = useDevicePluginPreference("reply-font");
  const prefix = `${encodeURIComponent(environmentId)}/${pluginCustomReplyFontKey}${pluginId}:`;
  const saved = selected.startsWith(prefix) ? selected.slice(prefix.length) : "";
  const commit = (value: string) => {
    const family = value.trim();
    if (isPluginCustomReplyFont(family)) setSelected(`${prefix}${family}`);
    else if (!family && saved) setSelected("");
  };
  return (
    <label className="flex items-center justify-between gap-2 text-body">
      <T>Custom reply font</T>
      <Input
        key={saved}
        className="w-48"
        size="compact"
        defaultValue={saved}
        maxLength={100}
        onBlur={(event) => commit(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          commit(event.currentTarget.value);
        }}
      />
    </label>
  );
}

function PluginCssSwitch({
  environmentId,
  pluginId,
  name,
}: {
  environmentId: EnvironmentId;
  pluginId: PluginId;
  name: string;
}) {
  const labelId = useId();
  const gt = useGT();
  const [value, setValue] = useDevicePluginPreference(pluginPanelCssKey(environmentId, pluginId));
  return (
    <div className="flex items-center justify-between gap-2 text-body">
      <span id={labelId}>
        <span className="block">{name}</span>
        <span className="block text-meta text-muted-foreground">{gt("Custom CSS")}</span>
      </span>
      <Switch
        aria-labelledby={labelId}
        checked={value === "enabled"}
        onCheckedChange={(checked) => setValue(checked ? "enabled" : "")}
      />
    </div>
  );
}
