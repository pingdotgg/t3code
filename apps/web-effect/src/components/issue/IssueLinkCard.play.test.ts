import { it } from "@effect/vitest";
import { IssueTrackerKind, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { underI18n } from "../../i18n/I18n.test-fixtures.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import * as SourceControlApiFixtures from "../../services/SourceControlApi.test-fixtures.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { IssueLinkCard } from "./IssueLinkCard.ts";

const LINEAR = IssueTrackerKind.make("linear");
const LINEAR_TITLE = "Linear links open their card";

// The memory host with a Linear workspace bound to its project; Linear issue WEB-17 reads as #98.
const sourceControl = Layer.effect(
  SourceControlApi.SourceControlApi,
  Effect.map(SourceControlApi.SourceControlApi, (api) => ({
    ...api,
    issueTrackers: () =>
      Effect.succeed({
        trackers: [
          {
            tracker: LINEAR,
            displayName: "Linear",
            host: "linear.app",
            scopeNoun: "team",
            credential: { label: "Personal API key", helpUrl: null },
            connected: true,
            account: "julius",
            detail: null,
            workspace: "acme",
            scopes: [],
          },
        ],
        bindings: { [ProjectId.make("proj-1")]: { tracker: LINEAR, scope: "WEB" } },
      }),
    issueDetail: (ref: Parameters<typeof api.issueDetail>[0]) =>
      ref.tracker === LINEAR && ref.key === "WEB-17"
        ? Effect.map(
            api.issueDetail({
              ...ref,
              tracker: IssueTrackerKind.make("github"),
              host: "github.com",
              scope: "pingdotgg/t3code",
              key: "98",
            }),
            (detail) => ({ ...detail, title: LINEAR_TITLE, scope: "WEB", displayKey: "WEB-17" }),
          )
        : api.issueDetail(ref),
  })),
).pipe(Layer.provide(SourceControlApiFixtures.layerMemory));

it.effect(
  "a standalone tracker's link shows its issue through the project bound to it, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(IssueLinkCard), {
        url: "https://linear.app/acme/issue/WEB-17/linear-links",
        anchorId: "linear-link",
        environmentId: memoryEnvironmentId,
      });
      yield* play.expect(Locator.text(LINEAR_TITLE)).toExist();
      yield* play.expect(Locator.text("WEB-17")).toExist();
    }).pipe(Effect.provide(LayersFixtures.makeTestWith({}, sourceControl))),
);
