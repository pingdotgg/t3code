import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { underI18n } from "../../i18n/I18n.test-fixtures.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { PullRequestDetailPanel } from "./PullRequestDetailPanel.ts";

const reference = {
  environmentId: EnvironmentId.make("memory"),
  projectId: ProjectId.make("proj-1"),
  host: "github.com",
  repository: "pingdotgg/t3code",
  number: 142,
};

it.effect(
  "Summary shows placeholders, not Reviewers None and Comments (0), while activity loads, as apps/web (#59889)",
  () => {
    const release = Deferred.makeUnsafe<void>();
    // The memory host's activity, held back until the test lets it through.
    const heldActivity = Layer.effect(
      SourceControlApi.SourceControlApi,
      Effect.gen(function* () {
        const api = yield* SourceControlApi.SourceControlApi;
        return SourceControlApi.SourceControlApi.of({
          ...api,
          pullRequestActivity: (ref) =>
            Effect.andThen(Deferred.await(release), api.pullRequestActivity(ref)),
        });
      }),
    );
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(PullRequestDetailPanel), {
        reference,
        theme: "dark",
        initialTab: "summary",
      });
      yield* play.expect(Locator.text("Comments (…)")).toExist();
      yield* play.expect(Locator.text("None")).toBeAbsent();

      yield* Deferred.succeed(release, undefined);
      yield* play.expect(Locator.text("Comments (…)")).toBeAbsent();
      yield* play.expect(Locator.text("Comments (")).toExist();
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith({ url: "/" }, Layer.merge(heldActivity, ImageLightbox.layer)),
      ),
    );
  },
);
