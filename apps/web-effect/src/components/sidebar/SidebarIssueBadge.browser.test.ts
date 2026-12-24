import { IssueTrackerKind, type ThreadIssueLink } from "@t3tools/contracts/issue";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Router from "effect/ui/Router";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps, appHostLayer } from "../App.ts";
import { AppRoute } from "../../routes.ts";
import { project, thread } from "../../../testkit/FakeServer.ts";
import { makeBrowserApp } from "../../../testkit/PlayApp.ts";
import { initialMemoryIssues } from "../../../testkit/fixtures/SourceControl.ts";

const projectId = ProjectId.make("proj-local");

const issue: ThreadIssueLink = {
  tracker: IssueTrackerKind.make("linear"),
  host: "linear.app",
  scope: "example",
  key: "ABCDE-1234",
  projectId,
  url: "https://linear.app/example/issue/ABCDE-1234",
  source: "manual",
  linkedAt: "2026-11-26T01:00:00.000Z",
  displayKey: "ABCDE-1234",
  title: "Rate limit the relay",
};

// The tracker holds the linked issue, whose state the row reads as it shows.
const [hostedIssue] = initialMemoryIssues();
const held = {
  detail: { ...hostedIssue!.detail, ...issue, state: { category: "open", name: "Open" } },
} as const;

const layer = Layer.merge(
  makeBrowserApp({
    url: "/",
    primary: {
      issues: { hosted: [held] },
      shell: {
        projects: [project({ id: projectId, title: "t3code", workspaceRoot: "/workspace/t3code" })],
        threads: [
          thread({
            id: "issue-thread",
            projectId,
            title: "Fix it",
            branch: "main",
            issues: [{ ...issue, projectId, tracker: issue.tracker }],
          }),
        ],
      },
    },
  }),
  appHostLayer,
);

it.live("the sidebar issue badge shows the whole issue key, as apps/web (#51015)", () =>
  Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    ).pipe(
      Effect.flatMap((container) =>
        Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container)),
      ),
    );
    yield* Effect.promise(async () => {
      const badge = () => document.querySelector<HTMLElement>('[aria-label^="Issue ABCDE-1234"]');
      // The whole app boots in the page first, which takes longer while the suite runs in parallel.
      await expect.poll(badge, { timeout: 30_000 }).not.toBe(null);
      const key = [...(badge()?.querySelectorAll("span") ?? [])].find(
        (span) => span.textContent === "ABCDE-1234",
      );
      // A capped key (max-w-16) clipped "ABCDE-1234" with room to spare beside it.
      expect(key?.scrollWidth).toBeLessThanOrEqual(key?.clientWidth ?? 0);
    });
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
