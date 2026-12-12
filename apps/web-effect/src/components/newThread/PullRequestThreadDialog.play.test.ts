import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { underI18n } from "../../i18n/I18n.test-fixtures.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import * as SourceControlApiFixtures from "../../services/SourceControlApi.test-fixtures.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { PullRequestThreadDialog } from "./PullRequestThreadDialog.ts";

const PR_URL = "https://github.com/t3tools/t3code/pull/142";
const RTL_TITLE = "إصلاح شريط الأدوات";

const prepared: Array<string> = [];

// The memory host, with a right-to-left title and the checkouts it was asked for recorded.
const sourceControl = Layer.effect(
  SourceControlApi.SourceControlApi,
  Effect.map(SourceControlApi.SourceControlApi, (api) => ({
    ...api,
    resolvePullRequest: (input: Parameters<typeof api.resolvePullRequest>[0]) =>
      Effect.map(api.resolvePullRequest(input), (result) => ({
        pullRequest: { ...result.pullRequest, title: RTL_TITLE },
      })),
    preparePullRequestCheckout: (input: Parameters<typeof api.preparePullRequestCheckout>[0]) => {
      prepared.push(`${input.mode} ${input.reference} ${input.threadId ?? "-"}`);
      return api.preparePullRequestCheckout(input);
    },
  })),
).pipe(Layer.provide(SourceControlApiFixtures.layerMemory));

const testLayer = LayersFixtures.makeTestWith({}, sourceControl);

const props = {
  environmentId: memoryEnvironmentId,
  threadId: ThreadId.make("thread-draft"),
  cwd: "/workspace/app",
  initialReference: PR_URL,
  sourceControlProvider: null,
  canOperate: true,
};

it.effect(
  "resolves the reference, keeps a right-to-left title's opening words and checks it out in a worktree, as apps/web (#53851)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(PullRequestThreadDialog), props);
      yield* play.expect(HtmlLocator.role("dialog", { name: "Checkout pull request" })).toExist();
      yield* play.expect(HtmlLocator.label("pull request")).toHaveValue(PR_URL);
      const title = Locator.text(RTL_TITLE);
      yield* play.expect(title).toHaveAttribute("dir", "rtl");
      yield* play.expect(Locator.text("#142 · feat/effect-ui to main")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Worktree" }));
      assert.deepStrictEqual(prepared, [`worktree ${PR_URL} thread-draft`]);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("asks for a reference it can read before it resolves anything, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(PullRequestThreadDialog), {
      ...props,
      initialReference: null,
      canOperate: false,
    });
    const field = HtmlLocator.label("pull request");
    yield* play.type(field, "not a pull request");
    yield* play
      .expect(Locator.text("Use a pull request URL, checkout command, 123, or #123."))
      .toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Local" })).toBeDisabled();
    yield* play.expect(HtmlLocator.role("button", { name: "Worktree" })).toBeDisabled();
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "keeps showing a reference it resolved earlier while a retyped one waits to settle, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(PullRequestThreadDialog), props);
      const field = HtmlLocator.label("pull request");
      const title = Locator.text(RTL_TITLE);
      yield* play.expect(title).toExist();
      yield* play.type(field, "https://github.com/t3tools/t3code/pull/7");
      yield* play.expect(Locator.text("Resolving pull request...")).toExist();
      yield* TestClock.adjust("450 millis");
      yield* play.expect(Locator.text("Resolving pull request...")).toBeAbsent();
      yield* play.type(field, PR_URL);
      yield* play.expect(title).toExist();
      yield* play.expect(Locator.text("Resolving pull request...")).toBeAbsent();
    }).pipe(Effect.provide(testLayer)),
);
