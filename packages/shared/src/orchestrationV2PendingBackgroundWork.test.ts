import { describe, expect, it } from "vite-plus/test";
import { ProviderInstanceId, ProviderThreadId } from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
  deriveRunningSubagentCount,
  monitorHoldsWakeCompletion,
} from "./orchestrationV2PendingBackgroundWork.ts";

describe("backgroundWorkHoldsCompletion", () => {
  it.each([
    ["a dev server", false, [{ taskId: "dev", kind: "command" }]],
    ["a command the agent waits on", true, [{ taskId: "tests", kind: "command", awaited: true }]],
    ["a subagent", true, [{ taskId: "review", kind: "subagent" }]],
  ] as const)("with %s pending, holds completion: %s", (_case, holds, tasks) => {
    expect(backgroundWorkHoldsCompletion(tasks)).toBe(holds);
  });
});

describe("derivePendingBackgroundWork", () => {
  it("takes each subagent item's instance from its joined owner", () => {
    const owner = ProviderInstanceId.make("claude-owner");
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [],
      turnItems: [
        {
          id: "owned-item",
          owningProviderInstanceId: owner,
          type: "subagent",
          status: "running",
          title: null,
        },
        { id: "unknown-item", type: "subagent", status: "running", title: null },
      ],
    });
    expect(tasks).toEqual([
      { taskId: "owned-item", kind: "subagent", providerInstanceId: owner },
      { taskId: "unknown-item", kind: "subagent" },
    ]);
  });

  it("takes a roster subagent's instance from its owning provider thread", () => {
    const owner = ProviderInstanceId.make("claude-owner");
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [
        {
          id: ProviderThreadId.make("pt-owner"),
          providerInstanceId: owner,
          pendingBackgroundTasks: [
            {
              taskId: "roster-item",
              kind: "subagent",
              providerInstanceId: ProviderInstanceId.make("other"),
            },
          ],
        },
      ],
      turnItems: [],
    });
    expect(tasks).toEqual([{ taskId: "roster-item", kind: "subagent", providerInstanceId: owner }]);
  });

  it("returns empty while the latest run is not settled", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "running" },
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [{ taskId: "bg-1", description: "sleep 20", kind: "command" }],
        },
      ],
      turnItems: [
        {
          id: "item-1" as never,
          type: "command_execution",
          status: "running",
          title: "npm test",
          nativeItemRef: null,
          input: "npm test",
        },
      ],
    });
    expect(tasks).toEqual([]);
  });

  it("does not keep a settled parent waiting for an idle child", () => {
    expect(
      derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [{ id: "idle-child", type: "subagent", status: "idle", title: "Review" }],
      }),
    ).toEqual([]);
  });

  it("returns pending work when the latest run is waiting (post-success, pre-checkpoint)", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "waiting" },
      providerThreads: [{ id: "pt-1" as never }],
      turnItems: [
        {
          id: "item-1" as never,
          type: "command_execution",
          status: "running",
          title: "npm test",
          nativeItemRef: { nativeId: "cmd-1" },
          input: "npm test",
        },
      ],
    });
    expect(tasks).toEqual([{ taskId: "cmd-1", description: "npm test", kind: "command" }]);
  });

  it("excludes rolled_back items when the latest run is waiting", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-2" as never, ordinal: 2, status: "waiting" },
      providerThreads: [{ id: "pt-1" as never }],
      runs: [
        { id: "run-1" as never, ordinal: 1, status: "rolled_back" },
        { id: "run-2" as never, ordinal: 2, status: "waiting" },
      ],
      turnItems: [
        {
          id: "item-old" as never,
          type: "command_execution",
          status: "running",
          title: "from rolled-back run",
          runId: "run-1",
          nativeItemRef: { nativeId: "cmd-old" },
          input: "sleep 99",
        },
        {
          id: "item-new" as never,
          type: "command_execution",
          status: "running",
          title: "still pending",
          runId: "run-2",
          nativeItemRef: { nativeId: "cmd-new" },
          input: "npm test",
        },
      ],
    });
    expect(tasks).toEqual([
      {
        taskId: "cmd-new",
        description: "still pending",
        kind: "command",
      },
    ]);
  });

  it("includes nonterminal turn items and excludes completed ones", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [{ id: "pt-1" as never }],
      turnItems: [
        {
          id: "item-1" as never,
          type: "command_execution",
          status: "running",
          title: "npm test",
          nativeItemRef: { nativeId: "cmd-1" },
          input: "npm test",
        },
        {
          id: "item-2" as never,
          type: "command_execution",
          status: "completed",
          title: "done",
          nativeItemRef: { nativeId: "cmd-2" },
          input: "echo done",
        },
      ],
    });
    expect(tasks).toEqual([{ taskId: "cmd-1", description: "npm test", kind: "command" }]);
  });

  it("excludes Grok persistent monitors", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [{ id: "pt-1" as never }],
      turnItems: [
        {
          id: "item-1" as never,
          type: "dynamic_tool",
          status: "running",
          title: "monitor logs",
          nativeItemRef: { nativeId: "mon-1" },
          input: { persistent: true, command: "tail -f" },
        },
        {
          id: "item-2" as never,
          type: "dynamic_tool",
          status: "running",
          title: "finite monitor",
          nativeItemRef: { nativeId: "mon-2" },
          input: { persistent: false, command: "sleep 5" },
        },
      ],
    });
    expect(tasks).toEqual([
      { taskId: "mon-2", description: "finite monitor", kind: "background_task" },
    ]);
  });

  it("does not reclassify an older active run as background work", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-2" as never, ordinal: 2, status: "cancelled" },
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [{ taskId: "provider-task", kind: "background_task" }],
        },
      ],
      runs: [
        { id: "run-1" as never, ordinal: 1, status: "running" },
        { id: "run-2" as never, ordinal: 2, status: "cancelled" },
      ],
      turnItems: [
        {
          id: "item-active" as never,
          type: "command_execution",
          status: "running",
          title: "foreground work",
          runId: "run-1",
          nativeItemRef: { nativeId: "cmd-active" },
          input: "vp check",
        },
      ],
    });

    expect(tasks).toEqual([]);
  });

  it("keeps active app_owned subagents across handoff and drops settled, rolled-back, or old provider_native ones", () => {
    const preHandoff = ProviderThreadId.make("pt-pre");
    const postHandoff = ProviderThreadId.make("pt-post");
    const postOwner = ProviderInstanceId.make("antigravity-main");
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-post" as never, ordinal: 3, status: "completed" },
      activeProviderThreadId: postHandoff,
      runs: [
        { id: "run-rolled-back" as never, ordinal: 1, status: "rolled_back" },
        { id: "run-pre" as never, ordinal: 2, status: "failed" },
        { id: "run-post" as never, ordinal: 3, status: "completed" },
      ],
      providerThreads: [
        {
          id: preHandoff,
          providerInstanceId: ProviderInstanceId.make("claude-main"),
          pendingBackgroundTasks: [{ taskId: "native-old", kind: "subagent" }],
        },
        {
          id: postHandoff,
          providerInstanceId: postOwner,
          pendingBackgroundTasks: [{ taskId: "native-current", kind: "subagent" }],
        },
      ],
      turnItems: [
        {
          id: "item-post-app",
          type: "subagent",
          origin: "app_owned",
          subagentId: "node-post-app",
          status: "running",
          title: "Post worker",
          runId: "run-post",
          childThreadId: "thread:post-child" as never,
        },
        {
          id: "item-remote-app",
          type: "subagent",
          origin: "app_owned",
          subagentId: "node-remote-app",
          status: "running",
          title: "Remote worker",
          runId: "run-pre",
          childThreadId: null,
        },
        {
          id: "item-stale-settled",
          type: "subagent",
          origin: "app_owned",
          subagentId: "node-stale-settled",
          status: "running",
          title: "Already finished",
          runId: "run-pre",
          childThreadId: "thread:stale-child" as never,
        },
        {
          id: "item-native-old",
          type: "subagent",
          origin: "provider_native",
          subagentId: "node-native-old",
          providerThreadId: preHandoff,
          status: "running",
          title: "Old native worker",
          runId: "run-pre",
          childThreadId: null,
        },
      ],
      subagents: [
        {
          id: "node-pre-app" as never,
          origin: "app_owned",
          status: "running",
          title: "Pre worker",
          prompt: "Audit pre-handoff code",
          runId: "run-pre",
          childThreadId: "thread:pre-child" as never,
        },
        {
          id: "node-pre-prompt-only" as never,
          origin: "app_owned",
          status: "waiting",
          title: null,
          prompt: "Inspect remote logs",
          runId: "run-pre",
          childThreadId: null,
        },
        {
          id: "node-post-app" as never,
          origin: "app_owned",
          status: "running",
          title: "Post worker",
          prompt: "Do post work",
          runId: "run-post",
          childThreadId: "thread:post-child" as never,
        },
        {
          id: "node-remote-app" as never,
          origin: "app_owned",
          status: "running",
          title: "Remote worker",
          prompt: "Do remote work",
          runId: "run-pre",
          childThreadId: null,
        },
        {
          id: "node-stale-settled" as never,
          origin: "app_owned",
          status: "completed",
          title: "Already finished",
          prompt: "Done",
          runId: "run-pre",
          childThreadId: "thread:stale-child" as never,
        },
        {
          id: "node-cancelled" as never,
          origin: "app_owned",
          status: "cancelled",
          title: "Cancelled",
          prompt: "Stopped",
          runId: "run-pre",
          childThreadId: "thread:cancelled-child" as never,
        },
        {
          id: "node-failed" as never,
          origin: "app_owned",
          status: "failed",
          title: "Failed",
          prompt: "Errored",
          runId: "run-pre",
          childThreadId: "thread:failed-child" as never,
        },
        {
          id: "node-interrupted" as never,
          origin: "app_owned",
          status: "interrupted",
          title: "Interrupted",
          prompt: "Interrupted",
          runId: "run-pre",
          childThreadId: "thread:interrupted-child" as never,
        },
        {
          id: "node-rolled-back" as never,
          origin: "app_owned",
          status: "running",
          title: "Rewound",
          prompt: "Rewound",
          runId: "run-rolled-back",
          childThreadId: "thread:rewound-child" as never,
        },
        {
          id: "node-native-old" as never,
          origin: "provider_native",
          status: "running",
          title: "Old native worker",
          prompt: "Old native",
          runId: "run-pre",
          childThreadId: null,
        },
      ],
    });
    expect(tasks).toEqual([
      { taskId: "native-current", kind: "subagent", providerInstanceId: postOwner },
      {
        taskId: "node-post-app",
        nativeItemId: "item-post-app",
        description: "Post worker",
        kind: "subagent",
        childThreadId: "thread:post-child",
      },
      {
        taskId: "node-remote-app",
        nativeItemId: "item-remote-app",
        description: "Remote worker",
        kind: "subagent",
      },
      {
        taskId: "node-pre-app",
        description: "Pre worker",
        kind: "subagent",
        childThreadId: "thread:pre-child",
      },
      {
        taskId: "node-pre-prompt-only",
        description: "Inspect remote logs",
        kind: "subagent",
      },
    ]);

    expect(
      derivePendingBackgroundWork({
        latestRun: null,
        hasActiveRun: false,
        providerThreads: [],
        turnItems: [],
        subagents: [
          {
            id: "node-unloaded-run" as never,
            origin: "app_owned",
            status: "running",
            title: "Pre worker",
            prompt: "Still running",
            runId: "run-pre",
            childThreadId: "thread:pre-child" as never,
          },
        ],
      }),
    ).toEqual([
      {
        taskId: "node-unloaded-run",
        description: "Pre worker",
        kind: "subagent",
        childThreadId: "thread:pre-child",
      },
    ]);

    expect(
      derivePendingBackgroundWork({
        latestRun: { id: "run-pre" as never, ordinal: 1, status: "rolled_back" },
        providerThreads: [],
        turnItems: [],
        subagents: [
          {
            id: "node-rewound-latest" as never,
            origin: "app_owned",
            status: "running",
            title: "Rewound",
            prompt: "Rewound",
            runId: "run-pre",
            childThreadId: "thread:rewound" as never,
          },
        ],
      }),
    ).toEqual([]);
  });
});

describe("derivePendingBackgroundWork kinds", () => {
  it("keeps the roster's kinds and names turn items by their type", () => {
    const tasks = derivePendingBackgroundWork({
      latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [
            { taskId: "bash", kind: "command" },
            { taskId: "tests", kind: "command", awaited: true },
            { taskId: "watch", kind: "monitor" },
            { taskId: "workflow", kind: "background_task" },
            {
              taskId: "followup",
              kind: "subagent",
              description: "Review src/math.ts",
              childThreadId: "thread:child" as never,
            },
          ],
        },
      ],
      turnItems: [
        {
          id: "item-sub" as never,
          type: "subagent",
          status: "running",
          title: "Review src/math.ts",
          nativeItemRef: { nativeId: "sub" },
          childThreadId: "thread:child" as never,
        },
        {
          id: "item-sub-followup" as never,
          type: "subagent",
          status: "waiting",
          title: "Review src/math.ts",
          childThreadId: "thread:child" as never,
        },
        {
          id: "item-sub-other" as never,
          type: "subagent",
          status: "running",
          title: "Review src/math.ts",
          childThreadId: "thread:other" as never,
        },
        {
          id: "item-cmd" as never,
          type: "command_execution",
          status: "running",
          title: null,
          nativeItemRef: { nativeId: "cmd" },
          input: "npm test",
        },
      ],
    });
    expect(tasks).toEqual([
      { taskId: "bash", kind: "command" },
      { taskId: "tests", kind: "command", awaited: true },
      { taskId: "watch", kind: "monitor" },
      { taskId: "workflow", kind: "background_task" },
      {
        taskId: "followup",
        description: "Review src/math.ts",
        kind: "subagent",
        childThreadId: "thread:child",
      },
      {
        taskId: "item-sub-other",
        description: "Review src/math.ts",
        kind: "subagent",
        childThreadId: "thread:other",
      },
      { taskId: "cmd", description: "npm test", kind: "command" },
    ]);
  });

  describe("pull request watches", () => {
    const watch = {
      startedAt: "2026-10-05T00:00:00.000Z",
      headSha: null,
      failedChecks: [],
      passed: false,
      passedChecks: [],
      remarksThrough: "2026-10-05T00:00:00.000Z",
      remarkIds: [],
      conflicting: false,
      wakes: 0,
    };
    const link = (
      number: number,
      extra: {
        source?: "agent" | "stack-dismissed";
        watched?: boolean;
        state?: "open" | "closed" | "merged";
      },
    ) => ({
      host: "github.com",
      repository: "acme/app",
      number,
      url: `https://github.com/acme/app/pull/${number}`,
      source: extra.source ?? "agent",
      snapshot: extra.state === undefined ? null : { state: extra.state },
      ...(extra.watched === false ? {} : { watch }),
    });
    const pullRequests = [
      link(1, {}),
      link(2, { watched: false }),
      link(3, { source: "stack-dismissed" }),
      link(4, { state: "merged" }),
      link(5, { state: "closed" }),
    ];

    it("keeps a settled run waiting on each visible watch, as an awaited monitor", () => {
      const tasks = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests,
      });
      expect(tasks).toEqual([
        {
          taskId: "pull-request-watch:github.com/acme/app#1",
          description: "Watching pull request #1",
          kind: "monitor",
          awaited: true,
        },
        {
          taskId: "pull-request-watch:github.com/acme/app#4",
          description: "Watching pull request #4",
          kind: "monitor",
          awaited: true,
        },
        {
          taskId: "pull-request-watch:github.com/acme/app#5",
          description: "Watching pull request #5",
          kind: "monitor",
          awaited: true,
        },
      ]);
      expect(backgroundWorkHoldsCompletion(tasks)).toBe(true);
    });

    it("keeps watching after a rewind while dropping the rolled-back run's work", () => {
      const tasks = derivePendingBackgroundWork({
        latestRun: { id: "run-2" as never, ordinal: 2, status: "rolled_back" },
        providerThreads: [
          {
            id: "pt-1" as never,
            pendingBackgroundTasks: [{ taskId: "bg-1", description: "sleep 20", kind: "command" }],
          },
        ],
        turnItems: [
          {
            id: "item-1" as never,
            type: "command_execution",
            status: "running",
            title: "abandoned",
            runId: "run-2",
            nativeItemRef: { nativeId: "cmd-1" },
            input: "sleep 99",
          },
        ],
        pullRequests: [link(1, { state: "open" })],
      });
      expect(tasks).toEqual([
        {
          taskId: "pull-request-watch:github.com/acme/app#1",
          description: "Watching pull request #1",
          kind: "monitor",
          awaited: true,
        },
      ]);
      expect(backgroundWorkHoldsCompletion(tasks)).toBe(true);
    });

    it("stops a watch whose checks all finished from holding the thread, while still listing it", () => {
      const tasks = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests: [{ ...link(1, {}), watch: { ...watch, passed: true, checksPending: false } }],
      });
      expect(tasks).toEqual([
        {
          taskId: "pull-request-watch:github.com/acme/app#1",
          description: "Watching pull request #1",
          kind: "monitor",
        },
      ]);
      expect(backgroundWorkHoldsCompletion(tasks)).toBe(false);
      // Unlike a monitor that wakes per line, it lets a comment wake's run complete too.
      expect(
        monitorHoldsWakeCompletion({
          latestRunBackgroundWake: true,
          pendingBackgroundTasks: tasks,
        }),
      ).toBe(false);
      expect(
        monitorHoldsWakeCompletion({
          latestRunBackgroundWake: true,
          pendingBackgroundTasks: [...tasks, { taskId: "tail", kind: "monitor" }],
        }),
      ).toBe(true);

      const running = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests: [{ ...link(1, {}), watch: { ...watch, checksPending: true } }],
      });
      expect(backgroundWorkHoldsCompletion(running)).toBe(true);

      // Its watch has yet to wake the agent with the merge, so settling on merge waits for it.
      const merged = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests: [
          {
            ...link(1, { state: "merged" }),
            watch: { ...watch, passed: true, checksPending: false },
          },
        ],
      });
      expect(backgroundWorkHoldsCompletion(merged)).toBe(true);

      const untilMerged = derivePendingBackgroundWork({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "completed" },
        providerThreads: [],
        turnItems: [],
        pullRequests: [
          {
            ...link(1, { state: "open" }),
            watch: { ...watch, passed: true, checksPending: false, until: "merged" as const },
          },
        ],
      });
      expect(backgroundWorkHoldsCompletion(untilMerged)).toBe(true);
    });
  });
});

describe("deriveRunningSubagentCount", () => {
  it("counts active subagent items while the parent run is active", () => {
    const input = {
      latestRun: { id: "run-1" as never, ordinal: 1, status: "running" as const },
      providerThreads: [
        {
          id: "pt-1" as never,
          pendingBackgroundTasks: [{ taskId: "cmd-1", kind: "command" as const }],
        },
      ],
      turnItems: [
        {
          id: "sub-1",
          type: "subagent" as const,
          status: "running" as const,
          title: "Audit A",
          childThreadId: "thread:child-a" as never,
        },
        {
          id: "sub-2",
          type: "subagent" as const,
          status: "pending" as const,
          title: "Audit B",
          childThreadId: "thread:child-b" as never,
        },
        {
          id: "sub-idle",
          type: "subagent" as const,
          status: "idle" as const,
          title: "Idle child",
          childThreadId: "thread:child-idle" as never,
        },
        {
          id: "sub-done",
          type: "subagent" as const,
          status: "completed" as const,
          title: "Done child",
          childThreadId: "thread:child-done" as never,
        },
        {
          id: "cmd-run",
          type: "command_execution" as const,
          status: "running" as const,
          title: "vp test",
        },
      ],
    };

    expect(derivePendingBackgroundWork(input)).toEqual([]);
    expect(deriveRunningSubagentCount(input)).toBe(2);
  });

  it("dedupes provider-thread roster subagents and follow-ups sharing a child thread", () => {
    expect(
      deriveRunningSubagentCount({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "running" },
        activeProviderThreadId: "pt-active",
        providerThreads: [
          {
            id: "pt-active" as never,
            pendingBackgroundTasks: [
              { taskId: "native-1", kind: "subagent" },
              { taskId: "native-only", kind: "subagent" },
              { taskId: "watch-1", kind: "monitor" },
            ],
          },
          {
            id: "pt-inactive" as never,
            pendingBackgroundTasks: [{ taskId: "stale-sub", kind: "subagent" }],
          },
        ],
        turnItems: [
          {
            id: "item-native-1",
            type: "subagent",
            status: "running",
            title: "Subagent 1",
            nativeItemRef: { nativeId: "native-1" },
            childThreadId: "thread:child-1" as never,
          },
          {
            id: "item-followup-1",
            type: "subagent",
            status: "waiting",
            title: "Subagent 1 follow-up",
            childThreadId: "thread:child-1" as never,
          },
          {
            id: "item-remote",
            type: "subagent",
            status: "running",
            title: "Remote child",
            childThreadId: null,
          },
        ],
      }),
    ).toBe(3);
  });

  it("returns 0 when the latest run is rolled back and skips items from rolled-back runs", () => {
    expect(
      deriveRunningSubagentCount({
        latestRun: { id: "run-1" as never, ordinal: 1, status: "rolled_back" },
        providerThreads: [
          {
            id: "pt-1" as never,
            pendingBackgroundTasks: [{ taskId: "stale-bg", kind: "subagent" }],
          },
        ],
        turnItems: [
          {
            id: "item-rewound",
            type: "subagent",
            status: "running",
            title: "Rewound",
            runId: "run-1",
          },
        ],
      }),
    ).toBe(0);

    expect(
      deriveRunningSubagentCount({
        latestRun: { id: "run-2" as never, ordinal: 2, status: "running" },
        runs: [
          { id: "run-1" as never, ordinal: 1, status: "rolled_back" },
          { id: "run-2" as never, ordinal: 2, status: "running" },
        ],
        providerThreads: [],
        turnItems: [
          {
            id: "item-rewound",
            type: "subagent",
            status: "running",
            title: "Rewound",
            runId: "run-1",
          },
          {
            id: "item-live",
            type: "subagent",
            status: "running",
            title: "Live",
            runId: "run-2",
          },
        ],
      }),
    ).toBe(1);
  });
});
