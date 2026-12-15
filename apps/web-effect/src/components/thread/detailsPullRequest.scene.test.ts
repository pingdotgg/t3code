import { ProjectId, ThreadId } from "@t3tools/contracts";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { SourceControlApi } from "../../services/SourceControlApi.ts";
import * as SourceControlApiFixtures from "../../services/SourceControlApi.test-fixtures.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { DetailsPullRequest, DetailsPullRequestMessage, LoadDetail } from "./detailsPullRequest.ts";

it.effect(
  "a linked pull request reads #number and title on one line above its checks summary, as apps/web (#53571)",
  () =>
    Effect.gen(function* () {
      const api = yield* SourceControlApi;
      const detail = yield* api.pullRequestDetail({
        environmentId: memoryEnvironmentId,
        projectId: ProjectId.make("proj-1"),
        repository: "pingdotgg/t3code",
        number: 142,
      });
      const s = yield* HtmlScene.make(DetailsPullRequest, {
        threadId: ThreadId.make("thread-1"),
        environmentId: memoryEnvironmentId,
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
        .toExist()
        .expect(HtmlLocator.role("button", { name: "Open checks: All checks passed" }))
        .toHaveText("All checks passed");
    }).pipe(Effect.provide(SourceControlApiFixtures.layerMemory)),
);
