import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { CLEAN_MAIN_CHECKOUT } from "../testkit/FakeServer.ts";
import { initialMemoryPullRequests } from "../testkit/fixtures/SourceControl.ts";
import { makePlayApp, PlayServers } from "../testkit/PlayApp.ts";

const mod = () => (isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
const PR_URL = "https://github.com/pingdotgg/t3code/pull/142";
const RTL_TITLE = "إصلاح شريط الأدوات";

/** A new thread's draft in a clean checkout whose host holds the stack, its bottom layer titled right to left. */
const checkoutApp = Layer.mergeAll(
  makePlayApp({
    url: "/new?env=local&project=proj-1",
    primary: {
      sourceControl: { vcs: CLEAN_MAIN_CHECKOUT },
      pullRequests: {
        hosted: initialMemoryPullRequests().map((pr) =>
          pr.entry.number === 142 ? { ...pr, entry: { ...pr.entry, title: RTL_TITLE } } : pr,
        ),
      },
    },
  }),
  TestGlobalEvents.layer,
);

it.effect(
  "a pasted pull request opens the checkout dialog, which keeps a right-to-left title's opening words and checks it out in a worktree (#53851)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.press("g", { ...mod(), shift: true });
      yield* play.type(HtmlLocator.label("Search refs..."), PR_URL);
      yield* play.click(HtmlLocator.role("button", { name: /^Checkout/ }));
      yield* play.expect(HtmlLocator.role("dialog", { name: "Checkout pull request" })).toExist();
      yield* play.expect(HtmlLocator.label("pull request")).toHaveValue(PR_URL);
      yield* play.expect(Locator.text(RTL_TITLE, { exact: false })).toHaveAttribute("dir", "rtl");
      yield* play.expect(Locator.text("#142 · feat/effect-ui to main", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Worktree" }));
      const [checkout] = (yield* PlayServers).primary.pullRequests.checkouts;
      assert.deepInclude(checkout, { mode: "worktree", reference: PR_URL });
    }).pipe(Effect.provide(checkoutApp)),
);

it.effect("the checkout dialog asks for a reference it can read before it resolves anything", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.press("g", { ...mod(), shift: true });
    yield* play.type(HtmlLocator.label("Search refs..."), PR_URL);
    yield* play.click(HtmlLocator.role("button", { name: /^Checkout/ }));
    const field = HtmlLocator.label("pull request");
    yield* play.type(field, "not a pull request");
    yield* play
      .expect(
        Locator.text("Use a pull request URL, checkout command, 123, or #123.", { exact: false }),
      )
      .toExist();
    // Read out as the reference changes, not as an alert, as apps/web.
    yield* play
      .expect(Locator.inside(HtmlLocator.role("dialog"), Locator.attr("aria-live", "polite")))
      .toHaveText("Use a pull request URL, checkout command, 123, or #123.");
    yield* play
      .expect(Locator.inside(HtmlLocator.role("dialog"), HtmlLocator.role("alert")))
      .toHaveCount(0);
    // The field names the message as its description, so it is read again on focus.
    yield* play.expect(field).toHaveAttribute("aria-invalid", "true");
    yield* play
      .expect(field)
      .toHaveAttribute("aria-describedby", "pull-request-reference-validation");
    yield* play
      .expect(Locator.attr("id", "pull-request-reference-validation"))
      .toHaveText("Use a pull request URL, checkout command, 123, or #123.");
    yield* play.expect(HtmlLocator.role("button", { name: "Local" })).toBeDisabled();
    yield* play.expect(HtmlLocator.role("button", { name: "Worktree" })).toBeDisabled();
    assert.lengthOf((yield* PlayServers).primary.pullRequests.checkouts, 0);
  }).pipe(Effect.provide(checkoutApp)),
);
