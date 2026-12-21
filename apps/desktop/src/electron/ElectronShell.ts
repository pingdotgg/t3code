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
import * as Semaphore from "effect/Semaphore";
import * as Option from "effect/Option";

import * as Electron from "electron";
import { msg } from "gt-i18n";

import type { DesktopAppSettings } from "../settings/DesktopAppSettings.ts";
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

type ApprovalStore = Pick<DesktopAppSettings["Service"], "get" | "updateApprovedLinkRules">;
const confirmedRules = new Set<string>();
const pendingRules = new Map<string, symbol>();
// Serialize rule snapshots and approval commits with settings writes, never with the dialog.
export const withLinkSettings = Semaphore.makeUnsafe(1).withPermits(1);

export const retainLinkApprovals = (store: ApprovalStore, rules: readonly string[]) => {
  for (const rule of confirmedRules) if (!rules.includes(rule)) confirmedRules.delete(rule);
  for (const rule of pendingRules.keys()) if (!rules.includes(rule)) pendingRules.delete(rule);
  return store.updateApprovedLinkRules((approved) =>
    approved.every((rule) => rules.includes(rule))
      ? approved
      : approved.filter((rule) => rules.includes(rule)),
  );
};

const confirmCustomUrlOpen = async (url: URL, rule: string) => {
  const appName = await Electron.app.getApplicationNameForProtocol(`${url.protocol}//`);
  const options: Electron.MessageBoxOptions = {
    type: "question",
    buttons: [m(msg({ context: "button, opens a link in another app" })`Open`), m(msg("Cancel"))],
    checkboxLabel: m(msg("Don’t ask again for this rule")),
    checkboxChecked: false,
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
  return parent
    ? Electron.dialog.showMessageBox(parent, options)
    : Electron.dialog.showMessageBox(options);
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
      readRules?: Effect.Effect<readonly string[]>,
      store?: ApprovalStore,
    ) => Effect.Effect<boolean>;
    readonly openSystemSettings: (pane: SystemSettingsPane) => Effect.Effect<boolean>;
    readonly copyText: (text: string) => Effect.Effect<void>;
    readonly showItemInFolder: (path: string) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/electron/ElectronShell") {}

/** @public */
export const make = ElectronShell.of({
  openExternal: Effect.fn("ElectronShell.openExternal")(function* (
    rawUrl,
    readRules = Effect.succeed([]),
    store,
  ) {
    const request = yield* withLinkSettings(
      Effect.gen(function* () {
        const rules = yield* readRules;
        const parsed = parseSafeExternalUrl(rawUrl, rules);
        if (Option.isNone(parsed)) return null;
        const url = new URL(parsed.value);
        const rule = isBuiltInSafeUrl(url) ? undefined : findCustomUrlSchemeRule(url, rules);
        if (
          rule === undefined ||
          confirmedRules.has(rule) ||
          (store && (yield* store.get).approvedLinkRules.includes(rule))
        ) {
          return { url, prompt: null };
        }
        if (pendingRules.has(rule)) return null;
        const token = Symbol();
        pendingRules.set(rule, token);
        return { url, prompt: { rule, token } };
      }),
    );
    if (!request) return false;
    const { url, prompt } = request;
    if (prompt) {
      const { rule, token } = prompt;
      const decision = yield* Effect.promise(() =>
        confirmCustomUrlOpen(url, rule).catch(() => null),
      );
      const result = yield* withLinkSettings(
        Effect.gen(function* () {
          if (pendingRules.get(rule) !== token) return "cancel";
          pendingRules.delete(rule);
          if (decision?.response !== 0) return "cancel";
          confirmedRules.add(rule);
          if (store && decision.checkboxChecked) {
            const saved = yield* store
              .updateApprovedLinkRules((rules) => (rules.includes(rule) ? rules : [...rules, rule]))
              .pipe(Effect.orElseSucceed(() => false));
            if (!saved) return "session";
          }
          return "open";
        }),
      );
      if (result === "cancel") return false;
      if (result === "session") {
        yield* Effect.promise(() =>
          Electron.dialog
            .showMessageBox({
              type: "warning",
              message: m(msg("Could not save approval. T3 Code will ask again after restart.")),
            })
            .catch(() => undefined),
        );
      }
    }
    return yield* Effect.promise(() =>
      Electron.shell.openExternal(url.href).then(
        () => true,
        () => false,
      ),
    );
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
