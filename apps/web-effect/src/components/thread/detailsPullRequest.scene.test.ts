import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";
import * as Scene from "effect/ui/testing/Scene";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { hostedPullRequest } from "../../../testkit/fixtures/SourceControl.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { PullRequestChecksPopover } from "../pullRequest/PullRequestChecksPopover.ts";
import { CHECKS_ROW } from "./detailsStyles.ts";
import { DetailsPullRequest, DetailsPullRequestMessage, LoadDetail } from "./detailsPullRequest.ts";

it.effect(
  "a linked pull request's title gets its own row, its #number and checks count below, as apps/web (#62536)",
  () =>
    Effect.gen(function* () {
      const detail = hostedPullRequest(142).detail;
      const s = yield* HtmlScene.make(DetailsPullRequest, {
        threadId: ThreadId.make("thread-1"),
        environmentId: LOCAL_ENVIRONMENT_ID,
        projectId: ProjectId.make("proj-1"),
        number: 142,
        url: detail.url,
        host: null,
        repository: "pingdotgg/t3code",
        title: detail.title,
        state: "open",
        isDraft: false,
        watching: false,
        inThisThread: false,
      });
      s.shared(I18n, { locale: "en" })
        .resolve(LoadDetail, DetailsPullRequestMessage.SucceededLoadDetail({ detail }))
        .expect(Locator.text(detail.title, { exact: false }))
        .toExist();
      s.expect(Locator.text("#142", { exact: false })).toExist();
      // apps/web's checks count, beside the number under the title.
      assert.deepStrictEqual(
        Scene.children(s.view, PullRequestChecksPopover).map((child) => child.props),
        [
          {
            checksState: "passing",
            checks: detail.checks,
            reference: null,
            stale: false,
            variant: "count",
            label: null,
            align: "start",
            triggerClass: CHECKS_ROW,
          },
        ],
      );
    }),
);

it.effect(
  "unresolved threads that block a merge disable the row's Merge, as apps/web (#65556)",
  () =>
    Effect.gen(function* () {
      const { detail } = hostedPullRequest(142);
      const blocked = { ...detail, unresolvedThreadsBlockMerge: true };
      const s = yield* HtmlScene.make(DetailsPullRequest, {
        threadId: ThreadId.make("thread-1"),
        environmentId: LOCAL_ENVIRONMENT_ID,
        projectId: ProjectId.make("proj-1"),
        number: 142,
        url: detail.url,
        host: null,
        repository: "pingdotgg/t3code",
        title: detail.title,
        state: "open",
        isDraft: false,
        watching: false,
        inThisThread: false,
      });
      const merge = HtmlLocator.role("button", { name: "Merge" });
      s.shared(I18n, { locale: "en" })
        .resolve(LoadDetail, DetailsPullRequestMessage.SucceededLoadDetail({ detail: blocked }))
        .expect(merge)
        .toHaveAttribute("aria-description", "Resolve all threads before merging");
      // Pressing it asks for no confirmation.
      s.click(merge).expect(HtmlLocator.role("alertdialog")).toBeAbsent();
    }),
);
