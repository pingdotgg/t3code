import { EnvironmentId, ProjectId, type TerminalSummary, ThreadId } from "@t3tools/contracts";
import type { ThreadIssueLink } from "@t3tools/contracts";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { assert, describe, it } from "@effect/vitest";

import { issueLinkKey, linkedIssueState } from "./sidebarIssueStates.ts";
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
});
