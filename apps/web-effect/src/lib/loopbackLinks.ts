import * as Command from "effect/ui/Command";
import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isWildcardHost,
} from "@t3tools/shared/hostClassification";
import { isLoopbackHost } from "@t3tools/shared/preview";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, type M } from "gt-i18n";

import * as DesktopHost from "../services/DesktopHost.ts";
import * as PortForwards from "../services/desktop/PortForwards.ts";
import * as Environments from "../services/Environments.ts";
import * as T3Rpc from "../services/T3Rpc.ts";
import { isElectron } from "./desktop.ts";

/** apps/web's loopbackWebPort: the port of an http(s) URL on a loopback or wildcard host. */
export function loopbackWebPort(url: string): number | null {
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return null;
  if (!isLoopbackHost(parsed.hostname) && !isWildcardHost(parsed.hostname)) return null;
  return Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
}

/**
 * apps/web's resolveReachableExternalServerUrl on the web: a loopback or wildcard URL at the
 * environment's own private address, or null when this machine has no route to it.
 */
export function reachableLoopbackUrl(
  url: string,
  environmentAddress: string | null,
): string | null {
  const parsed = URL.parse(url);
  if (parsed === null || loopbackWebPort(url) === null) return url;
  const environment = environmentAddress === null ? null : URL.parse(environmentAddress);
  if (environment === null || !isPrivateNetworkHost(environment.hostname)) return null;
  const host = environment.hostname.replace(/^\[|\]$/g, "");
  parsed.hostname = isLocalLoopbackHost(host)
    ? isLocalLoopbackHost(parsed.hostname)
      ? parsed.hostname
      : "localhost"
    : host.includes(":")
      ? `[${host}]`
      : host;
  return parsed.toString();
}

export const unreachableLoopbackMessage = (port: number, m: M) =>
  m(
    msg`localhost:${{ port }} runs on another machine, and port forwarding isn't available for it right now.`,
  );

export class LoopbackLinkError extends Schema.TaggedError<LoopbackLinkError>()(
  "LoopbackLinkError",
  { port: Schema.Number, detail: Schema.NullOr(Schema.String) },
) {}

/** Opens `url` in the system browser; false when the browser blocked the new tab. */
export const openInBrowser = Effect.fn("LoopbackLinks.openInBrowser")(function* (url: string) {
  const host = yield* Effect.serviceOption(DesktopHost.DesktopHost);
  const opened =
    host._tag === "Some"
      ? yield* host.value.openExternal(url).pipe(
          Effect.as(true),
          Effect.catchTags({ DesktopHostUnavailableError: () => Effect.succeed(false) }),
          Effect.orElseSucceed(() => true),
        )
      : false;
  return opened || window.open(url, "_blank", "noopener,noreferrer") !== null;
});

/**
 * apps/web's useOpenInSystemBrowser for a link to the environment's loopback: the desktop opens
 * it through a forward when the environment runs on another machine, and the web at the
 * environment's private address, or not at all. Returns whether a tab opened.
 */
export const openLoopbackLink = Effect.fn("LoopbackLinks.openLoopbackLink")(function* (
  url: string,
) {
  const port = loopbackWebPort(url) ?? 0;
  const rpc = yield* Effect.serviceOption(T3Rpc.T3Rpc);
  if (rpc._tag === "None") return yield* openInBrowser(url);
  const environmentId = yield* rpc.value.environmentId;
  if (isElectron) {
    const portForwards = yield* Effect.serviceOption(PortForwards.PortForwards);
    if (portForwards._tag === "None" || !(yield* portForwards.value.forwardable(environmentId))) {
      return yield* openInBrowser(url);
    }
    const forward = yield* portForwards.value
      .forward(environmentId, port)
      .pipe(
        Effect.mapError((error) => new LoopbackLinkError({ port, detail: error.detail || null })),
      );
    return yield* openInBrowser(PortForwards.forwardedUrl(forward, url));
  }
  const environments = yield* Effect.serviceOption(Environments.Environments);
  const entries =
    environments._tag === "Some"
      ? yield* Stream.runHead(environments.value.entries)
      : Option.none();
  const entry = Option.getOrUndefined(entries)?.find(
    (candidate) => candidate.environmentId === environmentId,
  );
  const reachable = reachableLoopbackUrl(url, entry?.address ?? null);
  if (reachable === null) return yield* new LoopbackLinkError({ port, detail: null });
  return yield* openInBrowser(reachable);
});

/** {@link openLoopbackLink} for a Markdown link. */
export class OpenLoopbackLink extends Command.Service<OpenLoopbackLink>()(
  "t3/markdown/OpenLoopbackLink",
  { args: { url: Schema.String }, error: LoopbackLinkError },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ url }: { readonly url: string }) => Effect.asVoid(openLoopbackLink(url))),
  );
}
