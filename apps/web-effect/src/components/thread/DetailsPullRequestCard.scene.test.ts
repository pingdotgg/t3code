import { ProjectId } from "@t3tools/contracts";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { loadLocale } from "../../i18n/messages.ts";
import { SourceControlApi } from "../../services/SourceControlApi.ts";
import * as SourceControlApiFixtures from "../../services/SourceControlApi.test-fixtures.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { DetailsPullRequestCard } from "./DetailsPullRequestCard.ts";

const reference = {
  projectId: ProjectId.make("proj-1"),
  repository: "pingdotgg/t3code",
  number: 142,
};

const memoryDetail = Effect.gen(function* () {
  const api = yield* SourceControlApi;
  return yield* api.pullRequestDetail({ environmentId: LOCAL_ENVIRONMENT_ID, ...reference });
}).pipe(Effect.provide(SourceControlApiFixtures.layerMemory));

it.effect(
  "the thread details pull request card shows its state, branches, checks, files and split by kind, as apps/web",
  () =>
    Effect.gen(function* () {
      const detail = yield* memoryDetail;
      const s = yield* HtmlScene.make(DetailsPullRequestCard, {
        environmentId: LOCAL_ENVIRONMENT_ID,
        reference,
        detail,
      });
      s.shared(I18n, { locale: "en" })
        .loaded("breakdown", {
          code: { additions: 1000, deletions: 80 },
          tests: { additions: 240, deletions: 4 },
          mocks: { additions: 0, deletions: 0 },
          generated: { additions: 0, deletions: 0 },
          docs: { additions: 0, deletions: 0 },
        })
        .expect(Locator.text("main ← feat/effect-ui"))
        .toExist()
        .expect(Locator.text("All checks passed"))
        .toExist()
        .expect(Locator.text("2 files"))
        .toExist()
        .expect(Locator.text("Tests"))
        .toExist();
    }),
);

it.effect(
  "a right-to-left title in the card lays out right to left, so a long one keeps its opening words, as apps/web (#53517)",
  () =>
    Effect.gen(function* () {
      const detail = yield* memoryDetail;
      const title = "إصلاح عرض الفواتير في لوحة التحكم عند تغيير العملة";
      const s = yield* HtmlScene.make(DetailsPullRequestCard, {
        environmentId: LOCAL_ENVIRONMENT_ID,
        reference,
        detail: { ...detail, title, additions: 0, deletions: 0 },
      });
      s.shared(I18n, { locale: "en" }).expect(Locator.text(title)).toHaveAttribute("dir", "rtl");
    }),
);

it.effect("the card's line counts follow the app language, as apps/web (#56007)", () =>
  Effect.gen(function* () {
    const detail = yield* memoryDetail;
    yield* loadLocale("de");
    const s = yield* HtmlScene.make(DetailsPullRequestCard, {
      environmentId: LOCAL_ENVIRONMENT_ID,
      reference,
      detail: { ...detail, additions: 1240, deletions: 84 },
    });
    s.shared(I18n, { locale: "de" })
      .loaded("breakdown", {
        code: { additions: 1000, deletions: 80 },
        tests: { additions: 240, deletions: 4 },
        mocks: { additions: 0, deletions: 0 },
        generated: { additions: 0, deletions: 0 },
        docs: { additions: 0, deletions: 0 },
      })
      .expect(Locator.text("+1.000"))
      .toExist()
      .expect(Locator.text("+1.240"))
      .toExist();
  }),
);
