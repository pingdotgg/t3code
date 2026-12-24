import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as Story from "effect/ui/testing/Story";

import { memoryStorage } from "../../../testkit/fixtures/AppsWebDrafts.ts";
import { PullRequestDetailPanel } from "./PullRequestDetailPanel.ts";
import { PullRequestDetailPanelMessage } from "./pullRequestDetailSchema.ts";
import {
  pullRequestReviewKey,
  ReadPullRequestReviewDraft,
  SavePendingReviewComments,
  SavePullRequestReviewSummary,
} from "./pullRequestReviewDrafts.ts";

const APPS_WEB_KEY = "t3code:pull-request-review-drafts:v1";
const reference = {
  environmentId: EnvironmentId.make("environment-local"),
  projectId: ProjectId.make("project-1"),
  host: "GitHub.com",
  repository: "Pingdotgg/T3code",
  number: 42,
};
// apps/web's pullRequestReviewKey for the same pull request.
const appsWebKey = JSON.stringify(["project-1", "github.com", "pingdotgg/t3code", 42]);
const otherKey = JSON.stringify(["project-1", "github.com", "pingdotgg/t3code", 7]);

/** What apps/web's zustand persist writes for pullRequestReviewStore. */
const appsWebReviewDrafts = {
  state: {
    drafts: {
      [appsWebKey]: [
        {
          id: "pending-review-comment-1",
          path: "src/app.ts",
          position: { kind: "added", newLine: 4 },
          startPosition: { kind: "added", newLine: 2 },
          body: "Rename this",
        },
        { id: "broken", path: "", body: 1 },
      ],
      [otherKey]: [
        {
          id: "pending-review-comment-2",
          path: "README.md",
          position: { kind: "deleted", oldLine: 9 },
          body: "Keep",
        },
      ],
    },
    commentBodies: { [appsWebKey]: "Half a comment" },
    summaries: { [appsWebKey]: "Mostly fine", [otherKey]: "Other summary" },
  },
  version: 0,
};

it.effect("a pull request opened with apps/web's unsent review shows it, and saves into it", () =>
  Effect.gen(function* () {
    const { storage, values } = memoryStorage({
      [APPS_WEB_KEY]: JSON.stringify(appsWebReviewDrafts),
    });
    vi.stubGlobal("window", { localStorage: storage });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    assert.strictEqual(pullRequestReviewKey(reference), appsWebKey);

    const s = Story.start(PullRequestDetailPanel, { reference, theme: "dark" });
    for (const query of [
      "detail",
      "stack",
      "linked",
      "guides",
      "config",
      "cached",
      "activity",
    ] as const) {
      s.keepPending(query);
    }
    const read = s.current.pending.find(
      (pending) => pending.command.name === "ReadPullRequestReviewDraft",
    );
    assert.deepStrictEqual(read?.command.args, { key: appsWebKey });
    const saved = yield* ReadPullRequestReviewDraft.make({ key: appsWebKey }).effect;
    s.resolve(ReadPullRequestReviewDraft, saved);

    // The comment form and the review summary keep their own text, as apps/web's forms do.
    assert.strictEqual(s.current.model.commentDraft, "Half a comment");
    assert.strictEqual(s.current.model.reviewSummary, "Mostly fine");
    assert.deepStrictEqual(s.current.model.pendingComments, [
      {
        id: "pending-review-comment-1",
        label: "app.ts, line 2-4",
        draft: {
          path: "src/app.ts",
          position: { kind: "added", newLine: 4 },
          startPosition: { kind: "added", newLine: 2 },
          body: "Rename this",
        },
      },
    ]);

    s.send(PullRequestDetailPanelMessage.RemovedPendingComment({ id: "pending-review-comment-1" }));
    const save = s.current.pending.find(
      (pending) => pending.command.name === "SavePendingReviewComments",
    );
    assert.deepStrictEqual(save?.command.args, { key: appsWebKey, comments: [] });
    yield* SavePendingReviewComments.make({ key: appsWebKey, comments: [] }).effect;
    s.resolve(SavePendingReviewComments, Component.noop);

    s.send(PullRequestDetailPanelMessage.UpdatedReviewSummary({ value: "Ship it" }));
    assert.strictEqual(s.current.model.commentDraft, "Half a comment");
    yield* SavePullRequestReviewSummary.make({ key: appsWebKey, body: "Ship it" }).effect;

    // apps/web's other pull requests' drafts stay as apps/web wrote them.
    const stored = JSON.parse(values.get(APPS_WEB_KEY) ?? "null");
    assert.deepStrictEqual(stored, {
      ...appsWebReviewDrafts,
      state: {
        ...appsWebReviewDrafts.state,
        drafts: { [otherKey]: appsWebReviewDrafts.state.drafts[otherKey] },
        summaries: { [otherKey]: "Other summary", [appsWebKey]: "Ship it" },
        // The comment neither app reads is set aside, not erased, as apps/web keeps it.
        unrestored: [{ drafts: { [appsWebKey]: [{ id: "broken", path: "", body: 1 }] } }],
      },
    });
  }),
);

const unreadableSummary = JSON.stringify({
  state: { drafts: {}, summaries: { "review-a": { text: "unsent" } }, commentBodies: {} },
  version: 0,
});
const malformedCollection = JSON.stringify({
  state: { drafts: null, summaries: { "review-a": "Summary A" }, commentBodies: {} },
  version: 0,
});
const otherVersion = JSON.stringify({ state: { reviews: [] }, version: 2 });

it.effect.each([
  {
    name: "keeps a summary it could not read when that pull request is edited",
    stored: unreadableSummary,
    edit: "review-a",
    saved: {
      state: {
        drafts: {},
        summaries: { "review-a": "Summary B" },
        commentBodies: {},
        unrestored: [{ summaries: { "review-a": { text: "unsent" } } }],
      },
      version: 0,
    },
  },
  {
    name: "keeps the drafts beside a collection it could not read",
    stored: malformedCollection,
    edit: "review-b",
    saved: {
      state: {
        drafts: {},
        summaries: { "review-a": "Summary A", "review-b": "Summary B" },
        commentBodies: {},
        unrestored: [{ drafts: null }],
      },
      version: 0,
    },
  },
  {
    name: "writes back a value of another version",
    stored: otherVersion,
    edit: "review-b",
    saved: {
      state: { summaries: { "review-b": "Summary B" }, unrestored: [otherVersion] },
      version: 0,
    },
  },
])("saving a review summary $name, as apps/web (#62172)", ({ stored, edit, saved }) =>
  Effect.gen(function* () {
    const { storage, values } = memoryStorage({ [APPS_WEB_KEY]: stored });
    vi.stubGlobal("window", { localStorage: storage, addEventListener: () => undefined });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        vi.unstubAllGlobals();
        vi.resetModules();
      }),
    );
    // A fresh module each time, so the drafts are read from this storage.
    const save = Effect.gen(function* () {
      vi.resetModules();
      const drafts = yield* Effect.promise(() => import("./pullRequestReviewDrafts.ts"));
      yield* drafts.SavePullRequestReviewSummary.make({ key: edit, body: "Summary B" }).effect;
    });
    yield* save;
    assert.deepStrictEqual(JSON.parse(values.get(APPS_WEB_KEY) ?? "null"), saved);
    // Saving again keeps what was set aside once, not twice.
    yield* save;
    assert.deepStrictEqual(JSON.parse(values.get(APPS_WEB_KEY) ?? "null"), saved);
  }),
);
