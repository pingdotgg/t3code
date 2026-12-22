import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type TerminalSummary,
  ThreadId,
} from "@t3tools/contracts";
import type { ThreadIssueLink } from "@t3tools/contracts";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as SourceControlApi from "../../services/SourceControlApi.ts";
import { PlayServers, sourceControlPlayApp } from "../../../testkit/PlayApp.ts";

import { issueLinkKey, linkedIssueState, readLinkedIssueStates } from "./sidebarIssueStates.ts";
import { runningTerminalsOf } from "./sidebarTerminals.ts";

const environmentId = EnvironmentId.make("env-1");

const terminal = (threadId: string, terminalId: string, running: boolean): TerminalSummary => ({
  threadId,
  terminalId,
  cwd: "/repo",
  worktreePath: null,
  status: "running",
  pid: 10,
  exitCode: null,
  exitSignal: null,
  hasRunningSubprocess: running,
  label: terminalId,
  updatedAt: "2026-12-03T00:00:00.000Z",
});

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
  it("keeps only terminals with a running subprocess, per thread", () => {
    const running = runningTerminalsOf(environmentId, [
      terminal("t1", "a", true),
      terminal("t1", "b", false),
      terminal("t2", "c", true),
    ]);
    const key = (threadId: string) =>
      threadKey({ environmentId, threadId: ThreadId.make(threadId) });
    assert.deepStrictEqual(running, { [key("t1")]: ["a"], [key("t2")]: ["c"] });
  });

  it("tints by an open issue first, waits for every state, then prefers not done", () => {
    const links = [link("1"), link("2")];
    const keyOf = (key: string) => issueLinkKey({ environmentId, link: link(key) });
    const open = { category: "open" as const, name: "Open" };
    const done = { category: "closed" as const, name: "Closed", closeReason: "completed" };
    const dropped = {
      category: "closed" as const,
      name: "Not planned",
      closeReason: "not_planned",
    };
    assert.deepStrictEqual(linkedIssueState(environmentId, links, { [keyOf("2")]: open }), open);
    assert.isNull(linkedIssueState(environmentId, links, { [keyOf("1")]: done }));
    assert.deepStrictEqual(
      linkedIssueState(environmentId, links, { [keyOf("1")]: done, [keyOf("2")]: dropped }),
      dropped,
    );
  });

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
});
