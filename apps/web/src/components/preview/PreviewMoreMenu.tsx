import type { DesktopPreviewColorScheme } from "@t3tools/contracts";
import { msg, useMessages, type Msg } from "gt-react";
import { EllipsisIcon, Minus, Plus as PlusIcon, RotateCcw } from "lucide-react";

import { useUiTranslation } from "../../hooks/useUiTranslation";

import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuShortcut,
  MenuRadioGroup,
  MenuRadioItem,
  MenuGroup,
  MenuGroupLabel,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

const COLOR_SCHEME_OPTIONS: ReadonlyArray<{
  value: DesktopPreviewColorScheme;
  label: string | Msg;
}> = [
  { value: "system", label: msg({ context: "color scheme" })`System` },
  { value: "light", label: msg({ context: "color scheme" })`Light` },
  { value: "dark", label: msg({ context: "color scheme" })`Dark` },
];

export interface PreviewMoreMenuActions {
  readonly hardReload: () => void;
  readonly setColorScheme: (colorScheme: DesktopPreviewColorScheme) => void;
  readonly zoomIn: () => void;
  readonly zoomOut: () => void;
  readonly resetZoom: () => void;
  readonly clearCookies: () => void;
  readonly clearCache: () => void;
  readonly openDevTools?: () => void;
  readonly toggleNativePictureInPicture?: () => void;
  readonly find?: () => void;
}

interface Props {
  enabled: boolean;
  actions: PreviewMoreMenuActions;
  zoomFactor: number;
  colorScheme: DesktopPreviewColorScheme;
  deviceToolbarVisible: boolean;
  onToggleDeviceToolbar: () => void;
  /** A backend without resize support keeps only the fit-to-page rendering. */
  canResize?: boolean;
  canSetColorScheme?: boolean;
  nativePictureInPicture: boolean;
  profileName: string | undefined;
  findShortcutLabel?: string | null;
  move?: { readonly label: string; readonly onMove: () => void };
}

const MenuTriggerButton = () => {
  const t = useUiTranslation();
  return (
    <SharedTooltipTrigger
      render={
        <MenuTrigger
          render={
            <Button variant="ghost" size="icon-xs" type="button" aria-label={t("Preview menu")} />
          }
        />
      }
      label={t("More")}
    >
      <EllipsisIcon />
    </SharedTooltipTrigger>
  );
};

export function PreviewMoreMenu({
  enabled,
  actions,
  zoomFactor,
  colorScheme,
  deviceToolbarVisible,
  onToggleDeviceToolbar,
  canResize = true,
  canSetColorScheme = true,
  nativePictureInPicture,
  profileName,
  findShortcutLabel,
  move,
}: Props) {
  const t = useUiTranslation();
  const m = useMessages();
  const zoomLabel = `${Math.round(zoomFactor * 100)}%`;
  const disabled = !enabled;
  return (
    <Menu>
      <MenuTriggerButton />
      <MenuPopup align="end" sideOffset={6}>
        {actions.find ? (
          <MenuItem onClick={actions.find} disabled={disabled}>
            {t("Find on page")}
            {findShortcutLabel ? <MenuShortcut>{findShortcutLabel}</MenuShortcut> : null}
          </MenuItem>
        ) : null}
        <MenuItem onClick={actions.hardReload} disabled={disabled}>
          {t("Hard reload")}
        </MenuItem>
        {actions.openDevTools ? (
          <MenuItem onClick={actions.openDevTools} disabled={disabled}>
            {t("Open DevTools")}
          </MenuItem>
        ) : null}
        {actions.toggleNativePictureInPicture ? (
          <MenuItem onClick={actions.toggleNativePictureInPicture} disabled={disabled}>
            {t(
              nativePictureInPicture
                ? "Close separate preview window"
                : "Open separate preview window",
            )}
          </MenuItem>
        ) : null}
        {move ? <MenuItem onClick={move.onMove}>{move.label}</MenuItem> : null}
        {canResize ? (
          <MenuItem onClick={onToggleDeviceToolbar} disabled={disabled}>
            {t(deviceToolbarVisible ? "Hide device toolbar" : "Show device toolbar")}
          </MenuItem>
        ) : null}
        {canSetColorScheme ? (
          <MenuSub>
            <MenuSubTrigger disabled={disabled}>{t("Appearance")}</MenuSubTrigger>
            <MenuSubPopup>
              <MenuRadioGroup
                value={colorScheme}
                onValueChange={(value) =>
                  actions.setColorScheme(value as DesktopPreviewColorScheme)
                }
              >
                {COLOR_SCHEME_OPTIONS.map((option) => (
                  <MenuRadioItem key={option.value} value={option.value}>
                    {m(option.label)}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuSubPopup>
          </MenuSub>
        ) : null}
        <MenuSeparator />
        <MenuItem
          closeOnClick={false}
          onClick={(event: React.MouseEvent) => event.preventDefault()}
          className="justify-between"
          disabled={disabled}
        >
          <span>{t("Zoom")}</span>
          <span className="flex items-center gap-1">
            <Button
              variant="outline"
              size="icon-xs"
              type="button"
              onClick={actions.zoomOut}
              aria-label={t("Zoom out")}
              disabled={disabled}
            >
              <Minus />
            </Button>
            <span className="min-w-12 text-center text-xs tabular-nums text-muted-foreground">
              {zoomLabel}
            </span>
            <Button
              variant="outline"
              size="icon-xs"
              type="button"
              onClick={actions.zoomIn}
              aria-label={t("Zoom in")}
              disabled={disabled}
            >
              <PlusIcon />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              type="button"
              onClick={actions.resetZoom}
              aria-label={t("Reset zoom")}
              disabled={disabled}
            >
              <RotateCcw />
            </Button>
          </span>
        </MenuItem>
        <MenuSeparator />
        <MenuGroup>
          {profileName ? (
            <MenuGroupLabel className="max-w-64">
              <span className="block truncate">{t("Profile: {name}", { name: profileName })}</span>
            </MenuGroupLabel>
          ) : null}
          <MenuItem onClick={actions.clearCookies}>{t("Clear cookies")}</MenuItem>
          <MenuItem onClick={actions.clearCache}>{t("Clear cache")}</MenuItem>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
