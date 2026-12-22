import { ProjectId, ThreadId } from "@t3tools/contracts";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator, Scene } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { SourceControlApi } from "../../services/SourceControlApi.ts";
import * as SourceControlApiFixtures from "../../services/SourceControlApi.test-fixtures.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { PullRequestChecksPopover } from "../pullRequest/PullRequestChecksPopover.ts";
import { CHECKS_ROW } from "./detailsStyles.ts";
import { DetailsPullRequest, DetailsPullRequestMessage, LoadDetail } from "./detailsPullRequest.ts";

it.effect(
  "a linked pull request reads #number and title on one line above its checks summary, as apps/web (#53571)",
  () =>
    Effect.gen(function* () {
      const api = yield* SourceControlApi;
      const detail = yield* api.pullRequestDetail({
        environmentId: LOCAL_ENVIRONMENT_ID,
        projectId: ProjectId.make("proj-1"),
        repository: "pingdotgg/t3code",
        number: 142,
      });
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
        .expect(Locator.text(`#142${detail.title}`))
        .toExist();
      // apps/web's summary checks popover, under the heading.
      assert.deepStrictEqual(
        Scene.children(s.view, PullRequestChecksPopover).map((child) => child.props),
        [
          {
            checksState: "passing",
            checks: detail.checks,
            reference: null,
            stale: false,
            variant: "summary",
            label: null,
            align: "start",
            triggerClass: CHECKS_ROW,
          },
        ],
      );
    }).pipe(Effect.provide(SourceControlApiFixtures.layerMemory)),
);
