import {
  IssueTrackerKind,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import { Router } from "effect/ui";
import { BrowserHost } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AppNoDeps, appHostLayer } from "../App.ts";
import { AppRoute } from "../../routes.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";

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

const layer = Layer.merge(
  LayersFixtures.makeBrowser({
    url: "/",
    server: {
      shell: {
        projects: [
          {
            id: projectId,
            environmentId: LOCAL_ENVIRONMENT_ID,
            title: "t3code",
            workspaceRoot: "/workspace/t3code",
            defaultProvider: ProviderInstanceId.make("devReplay"),
            defaultModel: "showcase",
          },
        ],
        threads: [
          {
            id: ThreadId.make("issue-thread"),
            environmentId: LOCAL_ENVIRONMENT_ID,
            projectId,
            title: "Fix it",
            status: "idle",
            provider: ProviderInstanceId.make("devReplay"),
            model: "showcase",
            interactionMode: "default",
            runtimeMode: "full-access",
            branch: "main",
            updatedAt: "2026-11-25T21:00:00.000Z",
            latestMessagePreview: null,
            hasPendingApproval: false,
            lastError: null,
            issues: [issue],
          },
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
      await expect.poll(badge).not.toBe(null);
      const key = [...(badge()?.querySelectorAll("span") ?? [])].find(
        (span) => span.textContent === "ABCDE-1234",
      );
      // A capped key (max-w-16) clipped "ABCDE-1234" with room to spare beside it.
      expect(key?.scrollWidth).toBeLessThanOrEqual(key?.clientWidth ?? 0);
    });
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
