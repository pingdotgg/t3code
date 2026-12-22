import {
  IssueTrackerKind,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import {
  ThreadDetailsCard,
  ThreadDetailsCardEvents,
  ThreadDetailsCardMessage,
} from "../thread/ThreadDetailsCard.ts";
import {
  changeRequestLinkAsk,
  mayOpenInPanel,
  panelHostThread,
  workspaceCommitOf,
} from "./openChangeRequest.ts";
import { PanelAsk } from "./panelRequest.ts";

const project = (id: string, repository: string) =>
  ({
    id: ProjectId.make(id),
    repositoryIdentity: {
      canonicalKey: `github.com/${repository}`,
      provider: SourceControlProviderKind.make("github"),
      displayName: repository,
      owner: repository.split("/")[0],
      name: repository.split("/")[1],
    },
  }) as never;

const projects = [project("api", "acme/api"), project("web", "acme/web")];

const resolve = (url: string, options?: { inApp?: boolean; issues?: boolean }) =>
  changeRequestLinkAsk({
    url,
    environmentId: LOCAL_ENVIRONMENT_ID,
    projectId: ProjectId.make("api"),
    projects,
    pullRequestsInApp: options?.inApp ?? true,
    issuesSupported: options?.issues ?? true,
  });

describe("changeRequestLinkAsk", () => {
  it("opens a chat link to a pull request in the panel, through the project that holds it", () => {
    assert.deepStrictEqual(
      resolve("https://github.com/acme/web/pull/12"),
      PanelAsk.OpenPullRequest({
        host: "github.com",
        repository: "acme/web",
        number: 12,
        projectId: ProjectId.make("web"),
      }),
    );
    assert.deepStrictEqual(
      resolve("https://github.com/acme/api/pull/3"),
      PanelAsk.OpenPullRequest({ host: "github.com", repository: "acme/api", number: 3 }),
    );
    // A link to a comment hands the panel the link to show, as apps/web's revealUrl.
    assert.deepStrictEqual(
      resolve("https://github.com/acme/api/pull/3#issuecomment-9"),
      PanelAsk.OpenPullRequest({
        host: "github.com",
        repository: "acme/api",
        number: 3,
        revealUrl: "https://github.com/acme/api/pull/3#issuecomment-9",
      }),
    );
  });

  it("opens an issue link in the panel only where the environment reads issues", () => {
    assert.strictEqual(resolve("https://github.com/acme/web/issues/7")?._tag, "OpenIssue");
    assert.isNull(resolve("https://github.com/acme/web/issues/7", { issues: false }));
  });

  it("leaves pull requests to the browser when the setting is off, and other links alone", () => {
    assert.isNull(resolve("https://github.com/acme/web/pull/12", { inApp: false }));
    assert.isFalse(mayOpenInPanel("https://example.com/docs"));
    assert.isTrue(mayOpenInPanel("https://github.com/acme/web/pull/12"));
    // A GitHub Enterprise issue: only a project bound to its host can say it is one.
    assert.isTrue(mayOpenInPanel("https://ghe.example.com/acme/web/issues/7"));
  });
});

describe("tracker issue links", () => {
  it("opens a Linear link through the project bound to its team, as apps/web", () => {
    const trackers = {
      trackers: [
        {
          tracker: IssueTrackerKind.make("linear"),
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
      bindings: {
        [ProjectId.make("web")]: { tracker: IssueTrackerKind.make("linear"), scope: "WEB" },
      },
    } as never;
    const url = "https://linear.app/acme/issue/WEB-17/fix-it";
    assert.isTrue(mayOpenInPanel(url));
    const ask = (withTrackers: boolean) =>
      changeRequestLinkAsk({
        url,
        environmentId: LOCAL_ENVIRONMENT_ID,
        projectId: ProjectId.make("api"),
        projects,
        pullRequestsInApp: true,
        issuesSupported: true,
        ...(withTrackers ? { trackers } : {}),
      });
    assert.deepStrictEqual(
      ask(true),
      PanelAsk.OpenIssue({
        projectId: ProjectId.make("web"),
        tracker: IssueTrackerKind.make("linear"),
        host: "linear.app",
        scope: "WEB",
        key: "WEB-17",
        url,
      }),
    );
    assert.isNull(ask(false));
  });
});

describe("commit links (#48573)", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  it("names a commit in the project's own repository only", () => {
    assert.isTrue(mayOpenInPanel(`https://github.com/acme/api/commit/${sha}`));
    assert.strictEqual(
      workspaceCommitOf(`https://github.com/acme/api/commit/${sha}`, projects[0]),
      sha,
    );
    assert.isNull(workspaceCommitOf(`https://github.com/acme/web/commit/${sha}`, projects[0]));
    assert.isNull(workspaceCommitOf("https://github.com/acme/api/pull/3", projects[0]));
  });

  it("opens a side chat's links in its parent's panel", () => {
    const thread = (id: string, parentThreadId: string | null, sideChat?: boolean) => ({
      id: ThreadId.make(id),
      lineage: {
        parentThreadId: parentThreadId === null ? null : ThreadId.make(parentThreadId),
        ...(sideChat ? { sideChat } : {}),
      },
    });
    const threads = [
      thread("parent", null),
      thread("side", "parent", true),
      thread("fork", "parent"),
    ];
    assert.strictEqual(panelHostThread(threads, ThreadId.make("side")).host?.id, "parent");
    assert.strictEqual(panelHostThread(threads, ThreadId.make("side")).clicked?.id, "side");
    assert.strictEqual(panelHostThread(threads, ThreadId.make("fork")).host?.id, "fork");
  });
});

const issue: ThreadIssueLink = {
  projectId: ProjectId.make("api"),
  tracker: IssueTrackerKind.make("github"),
  host: "github.com",
  scope: "acme/api",
  key: "7",
  url: "https://github.com/acme/api/issues/7",
  source: "manual",
  linkedAt: "2026-12-01T00:00:00.000Z" as never,
  displayKey: "#7",
  title: "Crash on start",
};

describe("ThreadDetailsCard issue rows", () => {
  it.effect("ask for the issue's own tab in the right panel instead of the browser", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadDetailsCard, {
        threadId: ThreadId.make("thread-1"),
        environmentId: LOCAL_ENVIRONMENT_ID,
        cwd: "/repo",
        environmentLabel: "Local",
        scripts: [],
        belowFind: false,
        branch: "main",
        worktreePath: null,
      });
      s.keepPending("config")
        .keepPending("remoteOpen")
        .keepPending("remoteEditors")
        .keepPending("settings")
        .keepPending("relations")
        .keepPending("facts")
        .keepPending("vcs")
        .keepPending("access")
        .send(ThreadDetailsCardMessage.PressedIssue({ link: issue, external: false }))
        .emitted(
          ThreadDetailsCardEvents.RequestedOpenChangeRequest({
            url: issue.url,
            ask: PanelAsk.OpenIssue({
              projectId: issue.projectId,
              tracker: issue.tracker,
              host: "github.com",
              scope: "acme/api",
              key: "7",
              url: issue.url,
            }),
            external: false,
          }),
        );
    }),
  );
});
