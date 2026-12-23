import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PREVIEW_ZOOM_FACTOR,
  FILL_PREVIEW_VIEWPORT,
  PREVIEW_ZOOM_LEVELS,
  type PreviewAdjustInput,
  type PreviewSessionSnapshot,
  type PreviewViewportSetting,
} from "@t3tools/contracts/preview";
import { PREVIEW_VIEWPORT_PRESETS } from "@t3tools/shared/previewViewport";
import { msg } from "gt-i18n";

import { m as resolveNow, useMessages } from "../../i18n/messages.ts";
import { previewEnvironment, useEnvironmentPreviewTunnelOff } from "../../state/preview.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { MenuOverlay, type MenuItem } from "../../ui/MenuButton.tsx";
import { alert } from "../../ui/uikit.ts";
import { RoundButton } from "./BrowserChrome.tsx";
import { browserTabUrl, loopbackUrlForDevice } from "./browserTabs.ts";

const APPEARANCES = [
  {
    id: "system",
    title: msg({ context: "appearance option, follow the system theme" })`System`,
  },
  { id: "light", title: msg({ context: "appearance option" })`Light` },
  { id: "dark", title: msg({ context: "appearance option" })`Dark` },
] as const;

const VIEWPORTS = [
  { id: "fill", title: msg("Fit to screen"), setting: FILL_PREVIEW_VIEWPORT },
  ...(["Phone", "Tablet", "Desktop"] as const).flatMap((category) => {
    const preset = PREVIEW_VIEWPORT_PRESETS.find((candidate) => candidate.category === category);
    if (!preset) return [];
    const setting: PreviewViewportSetting = {
      _tag: "preset",
      presetId: preset.id,
      width: preset.width,
      height: preset.height,
    };
    const title =
      category === "Phone"
        ? msg`Phone (${{ device: preset.label }})`
        : category === "Tablet"
          ? msg`Tablet (${{ device: preset.label }})`
          : msg`Desktop (${{ device: preset.label }})`;
    return [{ id: `preset:${preset.id}`, title, setting }];
  }),
];

/**
 * apps/mobile's BrowserTabMenu: the streamed tab's actions. Nitro's menus have no submenus, so
 * appearance, zoom, viewport and site data are titled sections of the one menu.
 */
export function BrowserTabMenu(props: {
  readonly environmentId: EnvironmentId;
  readonly tab: PreviewSessionSnapshot;
  readonly streaming: boolean;
  readonly ink: string;
  readonly scheme: "light" | "dark";
  readonly onAddToChat?: () => void;
  readonly onOpenOnDevice: (url: string) => void;
  readonly onPaste?: () => void;
  readonly onReleaseControl?: () => void;
}) {
  const { environmentId, tab, streaming, onPaste, onReleaseControl } = props;
  const m = useMessages();
  const tunnelOff = useEnvironmentPreviewTunnelOff(environmentId);
  const canClose = useAtomValue(previewEnvironment.close.permissionAtom(environmentId));
  const target = { threadId: tab.threadId as PreviewAdjustInput["threadId"], tabId: tab.tabId };
  const colorScheme = tab.colorScheme ?? "system";
  const zoomFactor = tab.zoomFactor ?? DEFAULT_PREVIEW_ZOOM_FACTOR;
  const zoomIndex = PREVIEW_ZOOM_LEVELS.indexOf(zoomFactor);
  const zoomTo = (step: -1 | 1) =>
    PREVIEW_ZOOM_LEVELS[
      Math.min(Math.max((zoomIndex < 0 ? 7 : zoomIndex) + step, 0), PREVIEW_ZOOM_LEVELS.length - 1)
    ]!;
  const viewportId =
    tab.viewport === undefined || tab.viewport._tag === "fill"
      ? "fill"
      : tab.viewport._tag === "preset"
        ? `preset:${tab.viewport.presetId}`
        : "custom";

  const deviceUrl = tunnelOff ? null : loopbackUrlForDevice(browserTabUrl(tab));
  const item = (
    group: string,
    id: string,
    title: string,
    extra: Partial<Pick<MenuItem, "systemImage" | "destructive" | "disabled" | "on">> = {},
  ): MenuItem => ({ group, id, title, on: false, ...extra });
  const close = item("", "close", m(msg("Close tab")), {
    systemImage: "xmark",
    destructive: true,
    disabled: !canClose,
  });
  const addToChat = props.onAddToChat
    ? [item("", "add-to-chat", m(msg("Add to chat")), { systemImage: "text.bubble" })]
    : [];
  // The device preview has its own webview and tunnel, so it doesn't wait for the stream.
  const openOnDevice = deviceUrl
    ? [item("", "open-on-device", m(msg("Open on this device")), { systemImage: "iphone" })]
    : [];
  const appearanceGroup = m(msg("Appearance"));
  const zoomGroup = m(msg`Zoom (${{ percent: Math.round(zoomFactor * 100) }}%)`);
  const viewportGroup = m(msg("Viewport"));
  const siteDataGroup = m(msg("Site data"));
  const items: MenuItem[] = streaming
    ? [
        ...addToChat,
        ...openOnDevice,
        ...(onPaste
          ? [
              item("", "paste", m(msg({ context: "verb" })`Paste`), {
                systemImage: "doc.on.clipboard",
              }),
            ]
          : []),
        ...(onReleaseControl
          ? [item("", "release-control", m(msg("Release control")), { systemImage: "hand.raised" })]
          : []),
        item("", "hard-reload", m(msg("Hard reload")), { systemImage: "arrow.clockwise.circle" }),
        close,
        ...APPEARANCES.map((option) =>
          item(appearanceGroup, `appearance:${option.id}`, m(option.title), {
            on: option.id === colorScheme,
          }),
        ),
        item(zoomGroup, "zoom:in", m(msg("Zoom in")), { systemImage: "plus.magnifyingglass" }),
        item(zoomGroup, "zoom:out", m(msg("Zoom out")), { systemImage: "minus.magnifyingglass" }),
        item(zoomGroup, "zoom:reset", m(msg("Actual size")), { systemImage: "1.magnifyingglass" }),
        ...VIEWPORTS.map((option) =>
          item(viewportGroup, `viewport:${option.id}`, m(option.title), {
            on: option.id === viewportId,
          }),
        ),
        item(siteDataGroup, "clear:cookies", m(msg("Clear cookies")), { destructive: true }),
        item(siteDataGroup, "clear:cache", m(msg("Clear cache")), { destructive: true }),
      ]
    : [...addToChat, ...openOnDevice, close];

  const adjust = async (change: Omit<PreviewAdjustInput, "threadId" | "tabId">) => {
    const result = await runAtomCommand(appAtomRegistry, previewEnvironment.adjust, {
      environmentId,
      input: { ...target, ...change },
    });
    if (result._tag === "Failure") alert(resolveNow(msg("Could not change this browser tab")), "");
  };

  const onSelect = (id: string) => {
    if (id === "close") {
      void runAtomCommand(appAtomRegistry, previewEnvironment.close, {
        environmentId,
        input: target,
      }).then((result) => {
        if (result._tag === "Failure")
          alert(resolveNow(msg("Could not close this browser tab")), "");
      });
      return;
    }
    if (id === "add-to-chat") return props.onAddToChat?.();
    if (id === "open-on-device" && deviceUrl) return props.onOpenOnDevice(deviceUrl);
    if (id === "paste") return onPaste?.();
    if (id === "release-control") return onReleaseControl?.();
    if (id === "hard-reload") return void adjust({ hardReload: true });
    if (id === "zoom:in") return void adjust({ zoomFactor: zoomTo(1) });
    if (id === "zoom:out") return void adjust({ zoomFactor: zoomTo(-1) });
    if (id === "zoom:reset") return void adjust({ zoomFactor: DEFAULT_PREVIEW_ZOOM_FACTOR });
    if (id === "clear:cookies") return void adjust({ clear: "cookies" });
    if (id === "clear:cache") return void adjust({ clear: "cache" });
    if (id.startsWith("appearance:")) {
      const option = APPEARANCES.find((candidate) => `appearance:${candidate.id}` === id);
      if (option) void adjust({ colorScheme: option.id });
      return;
    }
    if (id.startsWith("viewport:")) {
      const option = VIEWPORTS.find((candidate) => `viewport:${candidate.id}` === id);
      if (!option) return;
      void runAtomCommand(appAtomRegistry, previewEnvironment.resize, {
        environmentId,
        input: { ...target, viewport: option.setting },
      }).then((result) => {
        if (result._tag === "Failure") alert(resolveNow(msg("Could not change the viewport")), "");
      });
    }
  };

  return (
    <RoundButton icon="ellipsis" ink={props.ink} scheme={props.scheme}>
      <MenuOverlay
        items={items}
        onSelect={onSelect}
        accessibilityTitle={m(msg("Browser tab options"))}
      />
    </RoundButton>
  );
}
