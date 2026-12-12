import { assert, layer, vi } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Query } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";

import { memoryStorage } from "../../domain/composer/appsWebDrafts.test-fixtures.ts";
import * as SourceControlApiFixtures from "../../services/SourceControlApi.test-fixtures.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { I18n } from "../../i18n/I18n.ts";
import { GetCachedPullRequestDetail } from "./pullRequestDetailCache.ts";
import { PullRequestDetailPanel } from "./PullRequestDetailPanel.ts";
import { ReadPullRequestReviewDraft } from "./pullRequestReviewDrafts.ts";
import { KeepTabScroll, timelineKey } from "./pullRequestTimelineMemory.ts";
import { GetPullRequestDetail } from "./pullRequestWrites.ts";

const reference = {
  environmentId: memoryEnvironmentId,
  projectId: ProjectId.make("proj-1"),
  host: "github.com",
  repository: "pingdotgg/t3code",
  number: 142,
};
// apps/web's pullRequestDetailSnapshotKey for the same pull request.
const appsWebKey = `t3.pullRequests.detail:${JSON.stringify([
  memoryEnvironmentId,
  "proj-1",
  "github.com",
  "pingdotgg/t3code",
  142,
])}`;

layer(
  Layer.mergeAll(GetPullRequestDetail.layer, GetCachedPullRequestDetail.layer).pipe(
    Layer.provideMerge(Layer.mergeAll(SourceControlApiFixtures.layerMemory, Query.layer())),
  ),
)("pull request detail snapshots", (it) => {
  it.effect("a host's read is saved as apps/web's snapshot, and the next open shows it", () =>
    Effect.gen(function* () {
      const { storage, values } = memoryStorage();
      vi.stubGlobal("window", { localStorage: storage });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      assert.isNull(yield* GetCachedPullRequestDetail.get({ reference }));

      const read = yield* GetPullRequestDetail.get({ reference });
      assert.deepStrictEqual(JSON.parse(values.get("t3.pullRequests.recentDetails") ?? "[]"), [
        appsWebKey,
      ]);
      assert.strictEqual(JSON.parse(values.get(appsWebKey) ?? "null").headSha, "deadbeef142");

      const cached = yield* GetCachedPullRequestDetail.get({ reference });
      assert.strictEqual(cached?.number, read.number);
      assert.strictEqual(cached?.headSha, read.headSha);
      // The panel paints the snapshot while the host's read is still on its way, as apps/web.
      const scene = yield* HtmlScene.make(PullRequestDetailPanel, { reference, theme: "dark" });
      scene
        .shared(I18n, { locale: "en" })
        .keepPending("detail")
        .keepPending("stack")
        .keepPending("linked")
        .keepPending("guides")
        .keepPending("config")
        .keepPending("activity")
        .loaded("cached", cached);
      scene
        .resolve(ReadPullRequestReviewDraft, { comments: [], body: null, summary: null })
        // Each tab's scroller comes back where it was left, as apps/web's.
        .expectMount(KeepTabScroll({ key: `summary:${timelineKey(reference)}` }));
      assert.isAbove(
        HtmlLocator.queryAllByRole(scene.current.root, "heading", {
          name: read.title,
          hidden: true,
        }).length,
        0,
      );
      // Another pull request's snapshot is never shown for this one.
      assert.isNull(
        yield* GetCachedPullRequestDetail.get({ reference: { ...reference, number: 7 } }),
      );
    }),
  );
});
