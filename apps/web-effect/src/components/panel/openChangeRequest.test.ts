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

import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import {
  ThreadDetailsCard,
  ThreadDetailsCardEvents,
  ThreadDetailsCardMessage,
} from "../thread/ThreadDetailsCard.ts";
import { changeRequestLinkAsk, mayOpenInPanel } from "./openChangeRequest.ts";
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
    environmentId: memoryEnvironmentId,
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
  });

  it("opens an issue link in the panel only where the environment reads issues", () => {
    assert.strictEqual(resolve("https://github.com/acme/web/issues/7")?._tag, "OpenIssue");
    assert.isNull(resolve("https://github.com/acme/web/issues/7", { issues: false }));
  });

  it("leaves pull requests to the browser when the setting is off, and other links alone", () => {
    assert.isNull(resolve("https://github.com/acme/web/pull/12", { inApp: false }));
    assert.isFalse(mayOpenInPanel("https://example.com/docs"));
    assert.isTrue(mayOpenInPanel("https://github.com/acme/web/pull/12"));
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
        environmentId: memoryEnvironmentId,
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
            }),
            external: false,
          }),
        );
    }),
  );
});
