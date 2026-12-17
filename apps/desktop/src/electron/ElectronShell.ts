import { MAC_PERMISSION_SETTINGS_URLS } from "../permissions/MacPermission.ts";
import {
  isLocalEditorFileUrl,
  mergeExternalEditors,
  REMOTE_CAPABLE_EDITOR_IDS,
  remoteSchemeForEditor,
  type ExternalEditorDescriptor,
  type SystemSettingsPane,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Electron from "electron";

// Remote editor deep links and local editor file links must reach the OS handler.
const SAFE_WEB_PROTOCOLS = new Set(["http:", "https:"]);
const REMOTE_EDITOR_PROTOCOLS = new Set(
  REMOTE_CAPABLE_EDITOR_IDS.flatMap((id) => {
    const scheme = remoteSchemeForEditor(id);
    return scheme === undefined ? [] : [`${scheme}:`];
  }),
);

// "Use T3 Code in another app" opens these apps (apps/web/src/components/mcp/mcpApps.ts). Match
// each exact link shape the wizard sends, never a whole scheme.
const isAppLaunchUrl = (url: URL) =>
  url.protocol === "grokbot:" &&
  url.host === "app" &&
  url.pathname === "/v1/prompt" &&
  url.username.length === 0 &&
  url.password.length === 0 &&
  url.hash.length === 0 &&
  [...url.searchParams.keys()].join() === "text";

// Zed embeds [user@]host in the path; reject passwords and ports there.
const ZED_SSH_PATHNAME = /^\/(?:[^/@:]+@)?[^/@:]+\/.*$/;

const isRemoteEditorUrl = (
  url: URL,
  extraEditors: ReadonlyArray<ExternalEditorDescriptor> = [],
) => {
  const protocols =
    extraEditors.length === 0
      ? REMOTE_EDITOR_PROTOCOLS
      : new Set([
          ...REMOTE_EDITOR_PROTOCOLS,
          ...extraEditors.flatMap((editor) => {
            const scheme = remoteSchemeForEditor(editor);
            return scheme === undefined ? [] : [`${scheme}:`];
          }),
        ]);
  return (
    protocols.has(url.protocol) &&
    url.username.length === 0 &&
    url.password.length === 0 &&
    (url.protocol === "zed:"
      ? url.host === "ssh" && ZED_SSH_PATHNAME.test(url.pathname)
      : url.protocol === "jetbrains:"
        ? url.host === "gateway" &&
          url.pathname === "/ssh/environment" &&
          (url.searchParams.get("h") ?? "").length > 0
        : url.host === "vscode-remote" &&
          url.pathname.startsWith("/ssh-remote+") &&
          url.pathname.length > "/ssh-remote+".length)
  );
};

export function parseSafeExternalUrl(
  rawUrl: unknown,
  extraEditors: ReadonlyArray<ExternalEditorDescriptor> = [],
): Option.Option<string> {
  if (typeof rawUrl !== "string") {
    return Option.none();
  }

  try {
    const url = new URL(rawUrl);
    return SAFE_WEB_PROTOCOLS.has(url.protocol) ||
      isAppLaunchUrl(url) ||
      isRemoteEditorUrl(url, extraEditors) ||
      isLocalEditorFileUrl(
        url,
        extraEditors.length === 0 ? undefined : mergeExternalEditors(extraEditors),
      )
      ? Option.some(url.href)
      : Option.none();
  } catch {
    return Option.none();
  }
}

/** Links that open in the browser, for callers such as popups that carry no identity. */
export const parseWebExternalUrl = (rawUrl: unknown): Option.Option<string> =>
  Option.filter(parseSafeExternalUrl(rawUrl), (url) =>
    SAFE_WEB_PROTOCOLS.has(new URL(url).protocol),
  );

export class ElectronShell extends Context.Service<
  ElectronShell,
  {
    readonly openExternal: (rawUrl: unknown) => Effect.Effect<boolean>;
    readonly parseSafeExternalUrl: (rawUrl: unknown) => Option.Option<string>;
    readonly setPluginEditors: (
      editors: ReadonlyArray<ExternalEditorDescriptor>,
    ) => Effect.Effect<void>;
    readonly getPluginEditors: Effect.Effect<ReadonlyArray<ExternalEditorDescriptor>>;
    readonly openSystemSettings: (pane: SystemSettingsPane) => Effect.Effect<boolean>;
    readonly copyText: (text: string) => Effect.Effect<void>;
    readonly showItemInFolder: (path: string) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/electron/ElectronShell") {}

const makeService = () => {
  let pluginEditors: ReadonlyArray<ExternalEditorDescriptor> = [];

  return ElectronShell.of({
    parseSafeExternalUrl: (rawUrl) => parseSafeExternalUrl(rawUrl, pluginEditors),
    setPluginEditors: Effect.fn("ElectronShell.setPluginEditors")(function (editors) {
      return Effect.sync(() => {
        pluginEditors = editors;
      });
    }),
    getPluginEditors: Effect.sync(() => pluginEditors),
    openExternal: Effect.fn("ElectronShell.openExternal")(function (rawUrl) {
      return Option.match(parseSafeExternalUrl(rawUrl, pluginEditors), {
        onNone: () => Effect.succeed(false),
        onSome: (externalUrl) =>
          Effect.promise(() =>
            Electron.shell.openExternal(externalUrl).then(
              () => true,
              () => false,
            ),
          ),
      });
    }),
    openSystemSettings: Effect.fn("ElectronShell.openSystemSettings")(function (pane) {
      return Effect.promise(() =>
        Electron.shell.openExternal(MAC_PERMISSION_SETTINGS_URLS[pane]).then(
          () => true,
          () => false,
        ),
      );
    }),
    copyText: Effect.fn("ElectronShell.copyText")(function (text) {
      return Effect.promise(() => Electron.clipboard.writeText(text).catch(() => undefined));
    }),
    showItemInFolder: Effect.fn("ElectronShell.showItemInFolder")(function (path) {
      return Effect.sync(() => Electron.shell.showItemInFolder(path));
    }),
  });
};

export const layer = Layer.sync(ElectronShell, makeService);
