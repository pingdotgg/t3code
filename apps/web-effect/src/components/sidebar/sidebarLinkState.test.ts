import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { ThreadIssueLink } from "@t3tools/contracts/issue";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as SourceControlApi from "../../services/SourceControlApi.ts";
import { memoryIssueDetail } from "../../../testkit/fixtures/SourceControl.ts";
import { PlayServers, sourceControlPlayApp } from "../../../testkit/PlayApp.ts";

import { issueLinkKey, readLinkedIssueStates } from "./sidebarIssueStates.ts";

const environmentId = EnvironmentId.make("env-1");

const link = (key: string): ThreadIssueLink =>
  ({
    tracker: "github",
    host: "github.com",
    scope: "acme/api",
    key,
    projectId: ProjectId.make("proj-1"),
    url: `https://github.com/acme/api/issues/${key}`,
    source: "agent",
    linkedAt: "2026-12-03T00:00:00.000Z",
    displayKey: `#${key}`,
    title: `Issue ${key}`,
  }) as ThreadIssueLink;

describe("sidebar link state", () => {
  it.effect(
    "reads a GitLab project's linked issues in one summary batch, other issues by detail, as apps/web (#54539)",
    () =>
      Effect.gen(function* () {
        const reads: Array<string> = [];
        const open = { category: "open" as const, name: "Open" };
        const api = yield* Effect.map(SourceControlApi.SourceControlApi, (memory) =>
          SourceControlApi.SourceControlApi.of({
            ...memory,
            issueSummaries: (input) =>
              Effect.sync(() => {
                reads.push(`summaries ${input.keys.join(",")}`);
                return input.keys.map((key) => ({
                  tracker: input.tracker,
                  host: "gitlab.com",
                  scope: input.scope,
                  key,
                  displayKey: `#${key}`,
                  title: `Issue ${key}`,
                  url: `https://gitlab.com/acme/api/-/issues/${key}`,
                  author: null,
                  state: open,
                  createdAt: "2026-12-03T00:00:00.000Z",
                  updatedAt: "2026-12-03T00:00:00.000Z",
                  closedAt: null,
                  commentCount: 0,
                  labels: [],
                  assignees: [],
                }));
              }),
            issueDetail: (ref) =>
              Effect.sync(() => reads.push(`detail ${ref.key}`)).pipe(
                Effect.andThen(memory.issueDetail(ref)),
              ),
          }),
        );
        const gitLab = (key: string): ThreadIssueLink => ({
          ...link(key),
          tracker: IssueTrackerKind.make("gitlab"),
          host: "gitlab.com",
        });
        const links = [gitLab("7"), gitLab("8"), link("1")];
        const states = yield* readLinkedIssueStates(api, environmentId, links, true);
        assert.deepStrictEqual(reads, ["summaries 7,8", "detail 1"]);
        assert.deepStrictEqual(
          states.map(([key]) => key),
          [gitLab("7"), gitLab("8")].map((value) => issueLinkKey({ environmentId, link: value })),
        );
        // A server without summaries reads every issue's detail, as before.
        reads.length = 0;
        yield* readLinkedIssueStates(api, environmentId, links, false);
        assert.sameMembers(reads, ["detail 7", "detail 8", "detail 1"]);
        // The tracker holds none of these issues, so every detail read fails.
        assert.sameMembers(
          (yield* PlayServers).primary.misses.splice(0),
          ["1", "7", "8", "1"].map((key) => `local: issue ${key}, which the tracker does not hold`),
        );
      }).pipe(Effect.provide(sourceControlPlayApp())),
  );

  it.effect(
    "a thread's badge reads its issue details a window at a time, up to its first open issue, as apps/web (#63453)",
    () =>
      Effect.gen(function* () {
        const reads: Array<string> = [];
        const open = { category: "open" as const, name: "Open" };
        const closed = { category: "closed" as const, name: "Closed" };
        const api = yield* Effect.map(SourceControlApi.SourceControlApi, (memory) =>
          SourceControlApi.SourceControlApi.of({
            ...memory,
            issueDetail: (ref) =>
              Effect.sync(() => {
                reads.push(ref.key);
                const { url } = link(ref.key);
                return memoryIssueDetail(
                  {
                    tracker: ref.tracker,
                    host: "github.com",
                    scope: "acme/api",
                    key: ref.key,
                    displayKey: `#${ref.key}`,
                    title: `Issue ${ref.key}`,
                    url,
                    projectId: ProjectId.make("proj-1"),
                    projectTitle: "api",
                    author: null,
                    state: ref.key === "3" ? open : closed,
                    createdAt: "2026-12-03T00:00:00.000Z",
                    updatedAt: "2026-12-03T00:00:00.000Z",
                    closedAt: null,
                    commentCount: 0,
                    labels: [],
                    assignees: [],
                  },
                  [],
                );
              }),
          }),
        );
        const busy = ["1", "2", "3", "4", "5", "6", "7"].map(link);
        const other = [link("1"), link("8")];
        yield* readLinkedIssueStates(api, environmentId, [...busy, ...other], false, [busy, other]);
        // The busy thread's first window holds its open issue, so 5–7 are never read; the
        // other thread reuses issue 1's read.
        assert.sameMembers(reads, ["1", "2", "3", "4", "8"]);
      }).pipe(Effect.provide(sourceControlPlayApp())),
  );
});
