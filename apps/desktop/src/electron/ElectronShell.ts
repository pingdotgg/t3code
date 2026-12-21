import { MAC_PERMISSION_SETTINGS_URLS } from "../permissions/MacPermission.ts";
import {
  isLocalEditorFileUrl,
  REMOTE_CAPABLE_EDITOR_IDS,
  remoteSchemeForEditor,
} from "@t3tools/contracts/editor";
import type { SystemSettingsPane } from "@t3tools/contracts/ipc";
import { findCustomUrlSchemeRule } from "@t3tools/shared/customUrlSchemes";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Electron from "electron";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";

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

const isRemoteEditorUrl = (url: URL) =>
  REMOTE_EDITOR_PROTOCOLS.has(url.protocol) &&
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
        url.pathname.length > "/ssh-remote+".length);

const isBuiltInSafeUrl = (url: URL) =>
  SAFE_WEB_PROTOCOLS.has(url.protocol) ||
  isAppLaunchUrl(url) ||
  isRemoteEditorUrl(url) ||
  isLocalEditorFileUrl(url);

/**
 * `customUrlSchemeRules` are the user's allow rules. Only callers that act on a click the user
 * made pass them; popup and navigation handlers cannot tell a click from a script.
 */
export function parseSafeExternalUrl(
  rawUrl: unknown,
  customUrlSchemeRules: ReadonlyArray<string> = [],
): Option.Option<string> {
  if (typeof rawUrl !== "string") {
    return Option.none();
  }

  try {
    const url = new URL(rawUrl);
    return isBuiltInSafeUrl(url) || findCustomUrlSchemeRule(url, customUrlSchemeRules) !== undefined
      ? Option.some(url.href)
      : Option.none();
  } catch {
    return Option.none();
  }
}

// Rules already confirmed since launch. Settings stay the only persisted consent.
const confirmedRules = new Set<string>();

const confirmCustomUrlOpen = async (url: URL, rule: string): Promise<boolean> => {
  if (confirmedRules.has(rule)) return true;
  const appName = await Electron.app.getApplicationNameForProtocol(`${url.protocol}//`);
  const options: Electron.MessageBoxOptions = {
    type: "question",
    buttons: [m(msg({ context: "button, opens a link in another app" })`Open`), m(msg("Cancel"))],
    defaultId: 1,
    cancelId: 1,
    message: appName
      ? m(msg`Open this ${{ protocol: url.protocol.slice(0, -1) }} link in ${{ appName }}?`)
      : m(msg`Open this ${{ protocol: url.protocol.slice(0, -1) }} link?`),
    detail: m(
      msg`Your link rule ${{ rule }} allows this link:

${{ url: url.href.slice(0, 500) }}`,
    ),
  };
  const parent = Electron.BrowserWindow.getFocusedWindow();
  const { response } = await (parent
    ? Electron.dialog.showMessageBox(parent, options)
    : Electron.dialog.showMessageBox(options));
  if (response !== 0) return false;
  confirmedRules.add(rule);
  return true;
};

/** Links that open in the browser, for callers such as popups that carry no identity. */
export const parseWebExternalUrl = (rawUrl: unknown): Option.Option<string> =>
  Option.filter(parseSafeExternalUrl(rawUrl), (url) =>
    SAFE_WEB_PROTOCOLS.has(new URL(url).protocol),
  );

export class ElectronShell extends Context.Service<
  ElectronShell,
  {
    readonly openExternal: (
      rawUrl: unknown,
      customUrlSchemeRules?: ReadonlyArray<string>,
    ) => Effect.Effect<boolean>;
    readonly openSystemSettings: (pane: SystemSettingsPane) => Effect.Effect<boolean>;
    readonly copyText: (text: string) => Effect.Effect<void>;
    readonly showItemInFolder: (path: string) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/electron/ElectronShell") {}

/** @public */
export const make = ElectronShell.of({
  openExternal: Effect.fn("ElectronShell.openExternal")(function (rawUrl, customUrlSchemeRules) {
    return Option.match(parseSafeExternalUrl(rawUrl, customUrlSchemeRules), {
      onNone: () => Effect.succeed(false),
      onSome: (externalUrl) =>
        Effect.promise(async () => {
          const url = new URL(externalUrl);
          const rule = isBuiltInSafeUrl(url)
            ? undefined
            : findCustomUrlSchemeRule(url, customUrlSchemeRules ?? []);
          try {
            if (rule !== undefined && !(await confirmCustomUrlOpen(url, rule))) return false;
            await Electron.shell.openExternal(externalUrl);
            return true;
          } catch {
            return false;
          }
        }),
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

export const layer = Layer.succeed(ElectronShell, make);
