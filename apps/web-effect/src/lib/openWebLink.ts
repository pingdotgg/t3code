import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as Environments from "../services/Environments.ts";
import { PreviewApi } from "../services/PreviewApi.ts";
import * as ServerConfig from "../services/ServerConfig.ts";
import { SettingsCoreApi } from "../services/SettingsCoreApi.ts";
import * as T3Rpc from "../services/T3Rpc.ts";
import { loopbackWebPort, openInBrowser, openLoopbackLink } from "./loopbackLinks.ts";

const isWebUrl = (url: string) => {
  const protocol = URL.parse(url)?.protocol;
  return protocol === "http:" || protocol === "https:";
};

/**
 * apps/web's canOpenLinksInApp with the device's link preference: links open in the thread's
 * browser when this device prefers it, the session may operate previews, and the server hosts
 * browser tabs.
 */
const linksOpenInApp = Effect.gen(function* () {
  const settings = yield* Effect.serviceOption(SettingsCoreApi);
  const rpc = yield* Effect.serviceOption(T3Rpc.T3Rpc);
  const environments = yield* Effect.serviceOption(Environments.Environments);
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  if (
    Option.isNone(settings) ||
    Option.isNone(rpc) ||
    Option.isNone(environments) ||
    Option.isNone(serverConfig)
  )
    return false;
  const client = yield* Stream.runHead(settings.value.clientSettings);
  if (Option.getOrUndefined(client)?.browserLinkTarget !== "app") return false;
  const config = yield* Stream.runHead(serverConfig.value.config);
  if (Option.getOrUndefined(config)?.environment.capabilities.serverBrowser !== true) return false;
  const grants = yield* environments.value.sessionGrants(yield* rpc.value.environmentId);
  return grants.authenticated && grants.scopes.includes(AuthPreviewOperateScope);
}).pipe(Effect.orElseSucceed(() => false));

/**
 * apps/web's useOpenLink: a web link opens in the thread's in-app browser where it can, and
 * otherwise in the system browser, a loopback one by its route to the environment. Returns
 * whether it opened; a loopback link with no route fails with `LoopbackLinkError`.
 */
export const openWebLink = Effect.fn("openWebLink")(function* (url: string, threadId: ThreadId) {
  if (isWebUrl(url) && (yield* linksOpenInApp)) {
    const preview = yield* Effect.serviceOption(PreviewApi);
    if (Option.isSome(preview)) {
      const opened = yield* preview.value.open({ threadId, url }).pipe(Effect.isSuccess);
      if (opened) return true;
    }
  }
  return loopbackWebPort(url) === null ? yield* openInBrowser(url) : yield* openLoopbackLink(url);
});
