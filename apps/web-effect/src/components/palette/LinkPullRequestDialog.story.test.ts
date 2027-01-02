import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";
import * as Story from "effect/ui/testing/Story";

import { I18n } from "../../i18n/I18n.ts";

import {
  LinkPullRequestDialogMessage,
  LinkPullRequestDialogNoDeps,
} from "./LinkPullRequestDialog.ts";

const props = {
  thread: { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") },
  repositoryIdentity: null,
  projectId: ProjectId.make("proj-1"),
};

it("asks the host for a preview only once typing settles on a reference, as apps/web (#53567)", () => {
  const url = "https://github.com/pingdotgg/t3code/pull/142";
  const s = Story.start(LinkPullRequestDialogNoDeps, props);
  s.loaded("shell", { projects: [], threads: [] }).send(
    LinkPullRequestDialogMessage.UpdatedReference({ value: url }),
  );
  const settling = () => s.subscriptions.some((key) => key.startsWith("settle-reference"));
  assert.isTrue(settling());
  s.subscription(
    s.subscriptions.find((key) => key.startsWith("settle-reference")) ?? "",
    LinkPullRequestDialogMessage.SettledReference({ url }),
  );
  assert.strictEqual(s.model.settledUrl, url);
  assert.isFalse(settling());
});

it.effect(
  "a reference it cannot read marks the field invalid and describes it with the message, as apps/web (#69529)",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LinkPullRequestDialogNoDeps, props);
      const field = HtmlLocator.placeholder("Pull request URL or #42");
      const message = "Use a pull request URL, 123, or #123.";
      s.shared(I18n, { locale: "en" })
        .loaded("shell", { projects: [], threads: [] })
        .type(field, "not a pull request")
        .expect(field)
        .toHaveAttribute("aria-invalid", "true")
        .expect(field)
        .toHaveAttribute("aria-describedby", "link-pull-request-validation")
        .expect(Locator.attr("id", "link-pull-request-validation"))
        .toHaveText(message);
    }),
);
