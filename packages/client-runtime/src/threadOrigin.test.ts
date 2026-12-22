import {
  EnvironmentId,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { compactT3McpToolOutput } from "@t3tools/shared/toolOutput";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadOrigin, splitThreadNames } from "./threadOrigin.ts";
import { threadActionReference } from "./work-log/itemDetail.ts";

const here = EnvironmentId.make("here");
const there = EnvironmentId.make("there");
const parent = ThreadId.make("parent");
const child = ThreadId.make("child");
const launcher = { threadId: ThreadId.make("launcher"), environmentId: there, title: "Lead" };
const thread = (fields: Partial<OrchestrationV2AppThread>) => ({
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: ThreadId.make("root"),
  },
  forkedFrom: null,
  ...fields,
});

describe("resolveThreadOrigin", () => {
  it("leads to the closest origin", () => {
    expect(resolveThreadOrigin(thread({}), here)).toBeNull();
    expect(resolveThreadOrigin(thread({ launchedFrom: launcher }), here)).toEqual({
      kind: "launched",
      ref: { environmentId: there, threadId: launcher.threadId },
      title: "Lead",
    });
    expect(
      resolveThreadOrigin(
        thread({
          launchedFrom: launcher,
          forkedFrom: { type: "run", threadId: parent, runId: RunId.make("run") },
        }),
        here,
      ),
    ).toEqual({ kind: "fork", ref: { environmentId: here, threadId: parent }, title: null });
  });
});

describe("splitThreadNames", () => {
  it("links each name once and leaves the threads a summary does not name over", () => {
    const tests = { threadId: ThreadId.make("a"), title: "Write tests" };
    const longer = { threadId: ThreadId.make("b"), title: "Write tests again" };
    const silent = { threadId: ThreadId.make("c") };
    expect(
      splitThreadNames("2 delegated tasks finished (Write tests again, Write tests)", [
        tests,
        longer,
        silent,
      ]),
    ).toEqual({
      parts: ["2 delegated tasks finished (", longer, ", ", tests, ")"],
      unnamed: [silent],
    });
    // A title that only happens to be a word of the sentence is not a name.
    const word = { threadId: ThreadId.make("d"), title: "finished" };
    expect(splitThreadNames("1 task finished", [word])).toEqual({
      parts: ["1 task finished"],
      unnamed: [word],
    });
  });
});

describe("threadActionReference", () => {
  const toolName = "t3-code.t3_thread_launch";
  const call = (fields: object) =>
    ({
      type: "dynamic_tool",
      threadId: parent,
      toolName,
      status: "completed",
      input: {},
      ...fields,
    }) as unknown as OrchestrationV2TurnItem;
  const launched = (link?: string) =>
    compactT3McpToolOutput(toolName, {
      structuredContent: { threadId: "child", ...(link === undefined ? {} : { link }) },
    });

  it("finds the thread a call acted on, here or where its link says", () => {
    expect(threadActionReference(call({ output: launched() }), here)).toEqual({
      threadId: "child",
      environmentId: here,
    });
    expect(
      threadActionReference(
        call({
          output: launched(formatThreadLink({ environmentId: there, threadId: child }, "Child")),
        }),
        here,
      ),
    ).toEqual({ threadId: "child", environmentId: there });
  });

  it("names nothing for a call that failed, acted on its own thread or hides its environment", () => {
    expect(threadActionReference(call({ status: "failed", output: launched() }), here)).toBeNull();
    expect(threadActionReference(call({ threadId: "child", output: launched() }), here)).toBeNull();
    expect(
      threadActionReference(
        call({ input: { truncated: true, summary: "…" }, output: launched() }),
        here,
      ),
    ).toBeNull();
  });
});
