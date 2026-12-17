import {
  DesktopPasswordAction,
  DesktopPasswordCheck,
  DesktopPasswordResult,
  type DesktopPasswordResult as Result,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Electron from "electron";
import { msg } from "gt-i18n";
import { DesktopCustomFrontend } from "../../app/DesktopCustomFrontend.ts";
import { getDesktopUrl } from "../../electron/ElectronProtocol.ts";
import { DesktopEnvironment } from "../../app/DesktopEnvironment.ts";
import { ElectronWindow } from "../../electron/ElectronWindow.ts";
import { m } from "../../i18n/messages.ts";
import * as Schema from "effect/Schema";
import { requestChecks } from "../../window/OnePasswordCheck.ts";
import { PASSWORD_CHECK_CHANNEL, LOCAL_PASSWORD_CHANNEL } from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";
import { performLocalPassword } from "./localPasswordAction.ts";

const unavailable: Result = { type: "unavailable" };
export const localPassword = makeIpcMethod({
  channel: LOCAL_PASSWORD_CHANNEL,
  payload: DesktopPasswordAction,
  result: DesktopPasswordResult,
  handler: Effect.fn("desktop.ipc.localPassword")(function* (input, event) {
    const env = yield* DesktopEnvironment;
    if (env.platform !== "darwin" || !env.isDevelopment) return unavailable;
    const frontend = yield* DesktopCustomFrontend;
    const main = yield* (yield* ElectronWindow).main;
    if (Option.isNone(main) || !event) return unavailable;
    const window = main.value;
    const focused = () =>
      frontend.current() === undefined &&
      !window.isDestroyed() &&
      window.webContents.getURL().startsWith(getDesktopUrl(env.isDevelopment)) &&
      window.isFocused() &&
      event.sender.id === window.webContents.id &&
      event.senderFrame === window.webContents.mainFrame;
    if (!focused()) return unavailable;
    return yield* Effect.promise(async (): Promise<Result> => {
      // Keep both SDK and Keychain errors out of IPC, including any embedded identifiers.
      try {
        const { AsyncEntry } = await import("@napi-rs/keyring");
        const { environmentId, host, projectId, route } = input.scope;
        const identity = [environmentId, host, route, projectId].map(encodeURIComponent).join("/");
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
        const key = Buffer.from(digest).toString("hex");
        const entry = new AsyncEntry("T3 Code Local Login", key);
        return await performLocalPassword(input, {
          focused,
          get: async () => (await entry.getPassword()) ?? null,
          set: async (value) => {
            await entry.setPassword(value);
          },
          forget: async () => {
            await entry.deleteCredential();
          },
          confirm: async (label) => {
            if (!Electron.systemPreferences.canPromptTouchID()) return false;
            // A warm SDK session may not show 1Password's own authorization window.
            try {
              await Electron.systemPreferences.promptTouchID(
                m(msg`send ${{ label }} to ${{ host }} (${{ environmentId }})`),
              );
              return true;
            } catch {
              return false;
            }
          },
          resolve: async (account, reference) => {
            const sdk = await import("@1password/sdk");
            const client = await sdk.createClient({
              auth: new sdk.DesktopAuth(account),
              integrationName: "T3 Code",
              integrationVersion: env.appVersion,
            });
            return client.secrets.resolve(reference);
          },
        });
      } catch {
        return unavailable;
      }
    });
  }),
});

// A paired Mac can be in the background. Only a pre-enabled sign-in check
// is allowed here. Reading a linked value still needs the focused send path.
export const passwordCheck = makeIpcMethod({
  channel: PASSWORD_CHECK_CHANNEL,
  payload: DesktopPasswordCheck,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.passwordCheck")(function* (input, event) {
    const env = yield* DesktopEnvironment;
    if (!env.isDevelopment || env.platform !== "darwin" || !event) return;
    const main = yield* (yield* ElectronWindow).main;
    if (Option.isNone(main)) return;
    const window = main.value;
    if (
      window.isDestroyed() ||
      event.sender.id !== window.webContents.id ||
      event.senderFrame !== window.webContents.mainFrame
    )
      return;
    const frontend = yield* DesktopCustomFrontend;
    const frame = event.senderFrame;
    const eligible = () =>
      !window.isDestroyed() &&
      !window.webContents.isDestroyed() &&
      frame === window.webContents.mainFrame &&
      frontend.current() === undefined &&
      window.webContents.getURL().startsWith(getDesktopUrl(true));
    if (input.pending && !eligible()) return;
    requestChecks.observe(input.request, input.pending, eligible);
  }),
});
