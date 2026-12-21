import {
  IssueTrackerKind,
  ProjectId,
  type IssueTrackerConnection,
  type IssueTrackerConnectionList,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { classifyThreadLink, collectThreadLinks, resolveJiraIssueRef } from "./threadLinks";

describe("thread links", () => {
  it.each([
    [
      "https://github.com/acme/app/pull/12/files#diff-1",
      "pull",
      "acme/app#12",
      "https://github.com/acme/app/pull/12",
    ],
    [
      "https://acme.atlassian.net/browse/LIM-1234**",
      "jira",
      "LIM-1234",
      "https://acme.atlassian.net/browse/LIM-1234",
    ],
    [
      "https://acme.atlassian.net/jira/software/projects/LIM/boards/1?selectedIssue=LIM-9",
      "jira",
      "LIM-9",
      "https://acme.atlassian.net/browse/LIM-9",
    ],
    [
      "https://jira.acme.dev/jira/browse/OPS-3",
      "jira",
      "OPS-3",
      "https://jira.acme.dev/jira/browse/OPS-3",
    ],
  ])("classifies %s", (raw, kind, label, url) => {
    expect(classifyThreadLink(raw)).toEqual({ kind, label, url });
  });

  it.each([
    "https://github.com",
    "https://github.com/acme/app/",
    "https://github.com/acme/app/issues/7",
    "https://github.com/acme/app/commit/abcdef1234567",
    "https://github.com/acme/app/blob/main/src/index.ts",
    "https://example.com/browse/lowercase-1",
    "https://acme.atlassian.net/wiki/x",
  ])("ignores %s", (raw) => {
    expect(classifyThreadLink(raw)).toBeNull();
  });

  it("collects settled message links, newest mention first, without duplicates", () => {
    const row = (item: object) => ({ item }) as OrchestrationV2ProjectedTurnItem;
    const links = collectThreadLinks([
      row({ type: "user_message", text: "Fix https://acme.atlassian.net/browse/LIM-1 please" }),
      row({
        type: "assistant_message",
        streaming: false,
        text: "Opened [the PR](https://github.com/Acme/App/pull/3) for LIM-1.",
      }),
      row({ type: "user_message", text: "See https://github.com/acme/app/pull/3/files" }),
      row({
        type: "assistant_message",
        streaming: true,
        text: "https://github.com/acme/app/pull/4",
      }),
    ]);
    expect(links.map((link) => link.label)).toEqual(["acme/app#3", "LIM-1"]);
  });

  it("reads a Jira Cloud link through the connected site's account and its bound project", () => {
    const jira = IssueTrackerKind.make("jira");
    const scratch = ProjectId.make("scratch");
    const web = ProjectId.make("web");
    const api = ProjectId.make("api");
    const connection = {
      tracker: jira,
      displayName: "Jira",
      host: "atlassian.net",
      scopeNoun: "project",
      credential: { label: "API token", helpUrl: null },
      connected: true,
      account: "Dana",
      detail: null,
      workspace: "acme.atlassian.net",
      scopes: [],
    } satisfies IssueTrackerConnection;
    const resolve = (
      url: string,
      trackers: IssueTrackerConnectionList | undefined,
      preferredProjectId = scratch,
    ) =>
      resolveJiraIssueRef({
        url,
        projectIds: [scratch, web, api],
        preferredProjectId,
        trackers,
      })?.projectId ?? null;
    const unbound = { trackers: [connection], bindings: {} };
    const bound = {
      trackers: [connection],
      bindings: {
        [web]: { tracker: jira, scope: "WEB" },
        [api]: { tracker: jira, scope: "API", additionalScopes: ["LIM"] },
      },
    };
    const link = "https://acme.atlassian.net/browse/LIM-7";

    expect(
      resolveJiraIssueRef({
        url: link,
        projectIds: [scratch],
        preferredProjectId: scratch,
        trackers: unbound,
      }),
    ).toEqual({
      projectId: scratch,
      tracker: jira,
      host: "atlassian.net",
      scope: "LIM",
      key: "LIM-7",
    });
    expect(resolve(link, undefined)).toBeNull();
    expect(resolve(link, { ...unbound, trackers: [{ ...connection, account: null }] })).toBeNull();
    expect(resolve("https://other.atlassian.net/browse/LIM-7", unbound)).toBeNull();
    expect(resolve("https://jira.acme.dev/browse/LIM-7", unbound)).toBeNull();
    expect(resolve(link, bound)).toBe(api);
    expect(resolve("https://acme.atlassian.net/browse/OPS-1", bound, api)).toBe(api);
    expect(resolve("https://acme.atlassian.net/browse/OPS-1", bound)).toBe(web);
  });
});
