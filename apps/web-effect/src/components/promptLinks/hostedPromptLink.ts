import { promptLinkAppPath } from "@t3tools/shared/promptLinks";
import * as Schema from "effect/Schema";

import { isHostedStaticApp } from "../../cloud/hostedApp.ts";
import { storedJson } from "../../lib/storage.ts";
import { AppRoute } from "../../routes.ts";

// apps/web's useHostedPromptLinkLanding: on the hosted app, a prompt link first asks whether to
// open it in the desktop app or continue in this browser.

export const PromptLinkOpener = Schema.NullOr(Schema.Literals(["app", "browser"]));
export type PromptLinkOpener = typeof PromptLinkOpener.Type;

/** apps/web's "Remember my choice", under its key. */
export const storedPromptLinkOpener = storedJson("t3code:prompt-link-opener", PromptLinkOpener);

/**
 * The prompt link the hosted landing holds back: the route as a link, unless it is not a prompt
 * link or the user already chose to continue with it here. Continuing holds until the link leaves
 * the URL, as forwarding a copied `/threads/` link re-encodes it.
 */
export function heldPromptLink(input: {
  readonly hostedStatic: boolean;
  readonly route: AppRoute;
  readonly promptLinkContinued: boolean;
  /** The page's origin; the window's by default. */
  readonly origin?: string;
}): { readonly href: string; readonly appPath: string } | null {
  const origin =
    input.origin ?? (typeof window === "undefined" ? undefined : window.location.origin);
  if (
    input.promptLinkContinued ||
    !input.hostedStatic ||
    !isHostedStaticApp() ||
    origin === undefined
  ) {
    return null;
  }
  // `/new` is also this app's own new-thread page; only one with a prompt or PR is a link.
  const route = input.route;
  if (
    route._tag === "NewThread" &&
    route.search.prompt === undefined &&
    route.search.pr === undefined
  ) {
    return null;
  }
  const href = AppRoute.print(input.route);
  const appPath = promptLinkAppPath(new URL(href, origin).href, origin);
  return appPath === null ? null : { href, appPath };
}

/** `heldPromptLink` for the app's model. */
export const heldPromptLinkOf = (model: {
  readonly authState: string;
  readonly route: AppRoute;
  readonly promptLinkContinued: boolean;
}) =>
  heldPromptLink({
    hostedStatic: model.authState === "hosted-static",
    route: model.route,
    promptLinkContinued: model.promptLinkContinued,
  });
