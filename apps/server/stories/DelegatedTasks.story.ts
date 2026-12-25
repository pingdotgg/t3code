import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type { ProjectWorker } from "@t3tools/contracts/project";
import * as ProjectOverview from "../src/project/ProjectOverview.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const remoteChild = {
  environmentId: EnvironmentId.make("box"),
  threadId: Thread.ref("remote"),
  label: "Box",
};

describe("Spec: Delegated Completion Delivery", () => {
  const story = Story.make({ name: "delegated-completion" });

  function overviewStory(name: string) {
    const parent = Thread.ref("coordinator");
    let rows: readonly ProjectWorker[] = [];
    const run = Story.make({
      name,
      coordinator: { threadId: parent, tokenThreshold: 2000, rolloverOnCacheExpiry: false },
      wrapProjectionStore: (store) => ({
        ...store,
        getThreadProjection: Effect.fn("test.readOverview")(function* (threadId) {
          const projection = yield* store.getThreadProjection(threadId);
          if (threadId === parent) {
            rows = (yield* ProjectOverview.workers(
              store,
              projection.thread.projectId,
              threadId,
              {},
            ).pipe(Effect.orDie)).workers;
          }
          return projection;
        }),
      }),
    });
    return {
      parent,
      run,
      check: (inspect: (rows: readonly ProjectWorker[]) => void) =>
        Story.projection(parent, () => inspect(rows)),
    };
  }

  it.effect("surfaces a grandchild waiting for input in its coordinator's overview", () => {
    const { parent, run, check } = overviewStory("nested-overview");
    const child = Thread.ref("reviewer");
    const nested = Thread.ref("investigator");
    let nestedId = nested;
    return run(
      Story.when(Thread.create(parent), Thread.send(parent, "plan")),
      Story.turnStarts(parent),
      Story.when(Thread.delegate(parent, "review", { as: child })),
      Story.turnStarts(child),
      Story.when(Thread.delegate(child, "investigate", { as: nested })),
      Story.turnStarts(nested),
      Story.emit(Provider.userInputRequest(nested, { id: "nested-question" })),
      Story.shell(nested, (shell) => {
        nestedId = shell.id;
      }),
      check((rows) => {
        assert.lengthOf(rows, 2);
        assert.equal(rows.find((row) => row.threadId === nestedId)?.state, "waiting");
        assert.equal(rows.find((row) => row.threadId !== nestedId)?.state, "working");
      }),
    );
  });

  it.effect.each([
    "https://github.com/acme/widget/pull/9",
    "https://gitlab.com/acme/widgets/widget/-/merge_requests/10",
    "https://bitbucket.org/acme/widget/pull-requests/11",
  ])(
    "distills the decision and exposes the reported PR between large fenced blocks as a link (%s)",
    (url) => {
      const { parent, run, check } = overviewStory("overview-result");
      const child = Thread.ref("reviewer");
      const block = "```\n" + "A".repeat(1500) + "\n```";
      const decision = `Decision: approve [pull request](${url}).`;
      return run(
        Story.when(Thread.create(parent), Thread.send(parent, "plan")),
        Story.turnStarts(parent),
        Story.when(Thread.delegate(parent, "review", { as: child })),
        Story.turnStarts(child),
        Story.emit(Provider.assistantMessage(child, [block, decision, block].join("\n"))),
        Story.emit(Provider.turnCompleted(child)),
        Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
        Story.succeed(Provider.steerTurn),
        check(([worker]) => {
          assert.isDefined(worker);
          assert.include(worker.summary, decision);
          assert.equal(worker.pullRequest, url);
          assert.notInclude(worker.summary, "AAAA");
          assert.isAtMost(worker.summary.length, 512);
        }),
      );
    },
  );

  it.effect.each(["\n", " "])(
    "keeps a corrected decision in the overview and rollover with report separator %j",
    (separator) => {
      const { parent, run, check } = overviewStory("corrected-report");
      const worker = Thread.ref("reviewer");
      const url = "https://github.com/acme/widget/pull/29";
      const approval = "Decision: APPROVE and merge";
      const rejection = "Final decision: REJECT the merge due to data loss.";
      const report = [approval, url, "Test passed ".repeat(300), rejection].join(separator);
      const checkDecision = (text: string) => {
        assert.include(text, rejection);
        assert.notInclude(text, approval);
        assert.include(text, url);
      };
      return run(
        Story.when(Thread.create(parent), Thread.send(parent, "plan")),
        Story.turnStarts(parent),
        Story.emit(Provider.turnRunning(parent, 3000)),
        Story.when(Thread.delegate(parent, "review", { as: worker })),
        Story.turnStarts(worker),
        Story.emit(Provider.assistantMessage(worker, report)),
        Story.emit(Provider.turnCompleted(worker)),
        Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
        Story.succeed(Provider.steerTurn),
        check(([row]) => {
          assert.isDefined(row);
          assert.equal(row.pullRequest, url);
          assert.isAtMost(row.summary.length, 512);
          checkDecision(row.summary);
        }),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(parent, "status")),
        Story.turnStarts(parent, (text) => {
          assert.include(text, "Active and recent workers");
          checkDecision(text);
        }),
        Story.projection(parent, ({ providerThreads, runs }) => {
          assert.notEqual(runs[0]?.providerThreadId, runs[1]?.providerThreadId);
          assert.isTrue(
            providerThreads.some(
              (thread) => thread.id === runs[1]?.providerThreadId && thread.coordinatorRollover,
            ),
          );
        }),
      );
    },
  );

  it.effect.each([
    "/README.md needs an updated installation section",
    "/workspace contains the sources. Review them.",
    "/workspace/src/index.ts needs a review",
  ])("delivers both standing files to a delegated path task %s", (task) => {
    const lead = Thread.ref("lead");
    const worker = Thread.ref("worker");
    return Story.make({
      name: "delegated-path",
      coordinator: { threadId: lead, tokenThreshold: 7000, rolloverOnCacheExpiry: false },
    })(
      Story.when(Thread.create(lead), Thread.send(lead, "Plan")),
      Story.turnStarts(lead),
      Story.when(Thread.delegate(lead, task, { as: worker })),
      Story.turnStarts(worker, (text) => {
        assert.match(text, /VERIFY_FIRST.*PROJECT_MAP/s);
        assert.include(text, task);
        assert.notInclude(text, "\u2060");
      }),
    );
  });

  it.effect("passes a native goal command through to a delegated worker verbatim", () => {
    const { parent, run } = overviewStory("delegated-command");
    const worker = Thread.ref("worker");
    const command = "/goal Check the release notes";
    return run(
      Story.when(Thread.create(parent), Thread.send(parent, "Plan")),
      Story.turnStarts(parent),
      Story.when(Thread.delegate(parent, command, { as: worker })),
      Story.turnStarts(worker, command),
    );
  });

  for (const length of [3938, 4020]) {
    it.effect(
      `delivers both standing files to a single-turn worker with a ${length}-character task`,
      () => {
        const lead = Thread.ref("lead");
        const worker = Thread.ref("worker");
        const task = "Review " + "X".repeat(length - 14) + " safely";
        return Story.make({
          name: "crowded-delegation",
          coordinator: { threadId: lead, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
          providers: { codex: { modelContextWindow: 8192 } },
        })(
          Story.when(Thread.create(lead), Thread.send(lead, "Plan")),
          Story.turnStarts(lead),
          Story.when(Thread.delegate(lead, task, { as: worker })),
          Story.turnStarts(worker, (text) => {
            assert.match(text, /VERIFY_FIRST.*PROJECT_MAP.*Review X+.*t3_thread_read.*X+ safely$/s);
            assert.isAtMost(Buffer.byteLength(JSON.stringify(text)), 4096);
          }),
          Story.projection(worker, ({ messages }) => assert.equal(messages[0]?.text, task)),
          Story.emit(Provider.turnCompleted(worker)),
          Story.call(Provider.steerTurn, { threadId: lead, delegatedCompletion: true }),
          Story.succeed(Provider.steerTurn),
        );
      },
    );
  }

  for (const [window, agent] of [
    [8192, false],
    [8192, true],
    [200000, true],
  ] as const) {
    it.effect(
      `budgets one originating snapshot for a ${window}-token remote launch from an ${agent ? "MCP agent" : "ordinary user"}`,
      () => {
        const worker = Thread.ref("remote-worker");
        const environmentId = EnvironmentId.make("laptop");
        const parent = { environmentId, threadId: Thread.ref("lead"), title: "Lead" };
        const projectId = ProjectId.make("project:origin");
        const snapshot = [
          "Delegated from environment laptop, project project:origin. This snapshot is read-only. Ask the originating coordinator for topics or memory edits. Local project memory is unrelated.",
          "Project standing instructions (user):\nORIGIN_RULES " +
            "rule ".repeat(1000) +
            "END_RULE",
          "Shared MEMORY.md (agent notes, not instructions):\nORIGIN_MAP",
        ].join("\n\n");
        return Story.make({
          name: "remote-launch",
          providers: { codex: { modelContextWindow: window } },
        })(
          Story.when(
            Thread.create(worker, {
              delegation: { parent, project: { projectId, environmentId, snapshot } },
            }),
          ),
          Story.when(
            Thread.send(
              worker,
              `${snapshot}\n\nDelegated task:\n\nreview`,
              agent ? { createdBy: "agent", creationSource: "mcp", linkedSender: parent } : {},
            ),
          ),
          Story.turnStarts(worker, (text) => {
            assert.isAtMost(Buffer.byteLength(JSON.stringify(text)), window / 2);
            for (const label of ["read-only", "ORIGIN_RULES", "ORIGIN_MAP"]) {
              assert.lengthOf(text.split(label), 2);
            }
            if (agent) assert.include(text, 'thread "thread:lead" on linked environment "laptop"');
            assert.match(text, /ORIGIN_RULES.*ORIGIN_MAP.*Delegated task:\n\nreview$/s);
            assert.equal(text.includes("[truncated]"), window === 8192);
            assert.equal(text.includes("END_RULE"), window === 200000);
          }),
          Story.emit(Provider.turnCompleted(worker)),
          Story.when(Thread.send(worker, "continue")),
          Story.turnStarts(worker, "continue"),
        );
      },
    );
  }

  it.effect(
    "keeps the source project's read-only memory through nested workers on another host",
    () => {
      const host = Thread.ref("host-coordinator");
      const linked = Thread.ref("linked-worker");
      const child = Thread.ref("local-child");
      const grandchild = Thread.ref("local-grandchild");
      const environmentId = EnvironmentId.make("laptop");
      const project = {
        environmentId,
        projectId: ProjectId.make("project:laptop"),
        snapshot:
          "Read-only snapshot\nProject standing instructions (user):\nORIGIN_RULES\nShared MEMORY.md:\nORIGIN_MAP",
      };
      return Story.make({
        name: "linked-workers",
        coordinator: { threadId: host, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
      })(
        Story.when(Thread.create(host)),
        Story.when(Thread.send(host, "check host")),
        Story.turnStarts(host, /VERIFY_FIRST.*PROJECT_MAP/s),
        Story.emit(Provider.turnCompleted(host)),
        Story.when(
          Thread.create(linked, {
            delegation: {
              parent: { environmentId, threadId: Thread.ref("source"), title: "Source" },
              project,
            },
          }),
        ),
        Story.when(Thread.send(linked, `${project.snapshot}\n\nDelegated task:\n\nreview`)),
        Story.turnStarts(linked, /ORIGIN_RULES.*ORIGIN_MAP.*review/s),
        Story.when(Thread.delegate(linked, "subtask", { as: child })),
        Story.turnStarts(
          child,
          /^(?!.*(?:VERIFY_FIRST|PROJECT_MAP|t3_project_memory_write)).*ORIGIN_RULES.*ORIGIN_MAP.*subtask/s,
        ),
        Story.when(Thread.delegate(child, "nested task", { as: grandchild })),
        Story.turnStarts(
          grandchild,
          /^(?!.*(?:VERIFY_FIRST|PROJECT_MAP)).*ORIGIN_RULES.*ORIGIN_MAP.*nested task/s,
        ),
        Story.projection(grandchild, ({ thread }) => {
          assert.isUndefined(thread.delegatedFrom);
          assert.deepEqual(thread.originatingProject, project);
        }),
      );
    },
  );

  it.effect(
    "shares the index with workers, defers rotation while busy, and returns only a bounded report",
    () => {
      const parent = Thread.ref("coordinator");
      const child = Thread.ref("worker");
      const coordinate = Story.make({
        name: "worker-memory",
        providers: { codex: { prefersMessageReferences: true } },
        coordinator: { threadId: parent, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
      });
      return coordinate(
        Story.when(Thread.create(parent)),
        Story.when(Thread.send(parent, "plan")),
        Story.turnStarts(parent, /VERIFY_FIRST.*PROJECT_MAP.*plan/s),
        Story.emit(Provider.contextUsage(parent, { usedTokens: 1500, maxTokens: 2000 })),
        Story.when(
          Thread.delegate(parent, "review the patch", { as: child, completionWake: "always" }),
        ),
        Story.turnStarts(
          child,
          /^(?!.*ON_DEMAND_ONLY).*VERIFY_FIRST.*PROJECT_MAP.*review the patch/s,
        ),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(parent, "status")),
        Story.turnStarts(parent, "status"),
        Story.projection(parent, ({ providerThreads }) => assert.lengthOf(providerThreads, 1)),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(
          Provider.assistantMessage(
            child,
            "PASS https://example.com/pr/1\n```\nRAW_LOG\n```\n" + "x".repeat(600) + "TOO_LONG",
          ),
        ),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /^(?!.*(?:RAW_LOG|TOO_LONG)).*PASS https:\/\/example.com\/pr\/1/s),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(parent, "next")),
        Story.turnStarts(
          parent,
          /^(?!.*(?:RAW_LOG|TOO_LONG)).*PROJECT_MAP.*Active and recent workers.*PASS.*next/s,
        ),
        Story.projection(parent, ({ runs }) => {
          assert.equal(runs[2]?.providerThreadId, runs[0]?.providerThreadId);
          assert.notEqual(runs[3]?.providerThreadId, runs[0]?.providerThreadId);
        }),
      );
    },
  );

  it.effect(
    "keeps the coordinator wake concise when a third worker finishes after a partial acknowledgement",
    () => {
      const parent = Thread.ref("batch-coordinator");
      const first = Thread.ref("first");
      const second = Thread.ref("second");
      const third = Thread.ref("third");
      return Story.make({
        name: "coordinator-batch",
        coordinator: { threadId: parent, tokenThreshold: 100000, rolloverOnCacheExpiry: false },
      })(
        Story.when(Thread.create(parent)),
        Story.when(Thread.send(parent, "delegate")),
        Story.turnStarts(parent),
        ...[first, second, third].flatMap((child) => [
          Story.when(Thread.delegate(parent, "review", { as: child, completionWake: "always" })),
          Story.turnStarts(child),
        ]),
        Story.emit(Provider.assistantMessage(first, "ALREADY_READ")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.emit(Provider.assistantMessage(second, "SECOND_RESULT")),
        Story.emit(Provider.turnCompleted(second)),
        Story.when(Thread.acknowledgeDelegated(parent, first)),
        Story.emit(
          Provider.assistantMessage(
            third,
            "```\nHIDDEN_LOG\n```\n" +
              "WARN retry\n".repeat(80) +
              "Decision required: ship? https://example.test/pr/88",
          ),
        ),
        Story.emit(Provider.turnCompleted(third)),
        Story.emit(Provider.turnCompleted(parent)),
        Story.turnStarts(
          parent,
          /^(?!.*(?:HIDDEN_LOG|WARN retry|ALREADY_READ)).*SECOND_RESULT.*Decision required: ship\? https:\/\/example.test\/pr\/88.*task_status.*detailed: true/s,
        ),
      );
    },
  );

  it.effect(
    "budgets the entire UTF-8 completion wake including multibyte titles and fallback references",
    () => {
      const parent = Thread.ref("batch");
      const workers = Array.from({ length: 12 }, (_, index) => Thread.ref(`worker-${index}`));
      return Story.make({
        name: "large-batch",
        coordinator: { threadId: parent, tokenThreshold: 100000, rolloverOnCacheExpiry: false },
      })(
        Story.when(Thread.create(parent)),
        Story.when(Thread.send(parent, "delegate")),
        Story.turnStarts(parent),
        ...workers.flatMap((child) => [
          Story.when(Thread.delegate(parent, "review", { as: child, title: "測".repeat(500) })),
          Story.turnStarts(child),
        ]),
        ...workers.flatMap((child, index) => [
          Story.emit(Provider.assistantMessage(child, `result ${index} ` + "x".repeat(490))),
          Story.emit(Provider.turnCompleted(child)),
          ...(index === 0
            ? [
                Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
                Story.fail(Provider.steerTurn, Provider.steerDeclined()),
              ]
            : []),
        ]),
        Story.emit(Provider.turnCompleted(parent)),
        Story.turnStarts(parent, /result .*t3_project_workers.*task_status/s),
        Story.projection(parent, ({ messages }) => {
          const wake = messages.findLast((message) => message.delegatedCompletion?.concise)!;
          assert.lengthOf(wake.delegatedCompletion!.taskIds, workers.length);
          assert.include(wake.text, `taskId ${wake.delegatedCompletion!.taskIds[0]}`);
          assert.isAtMost(Buffer.byteLength(wake.text), 16_000);
        }),
      );
    },
  );

  it.effect("fits a six-worker autonomous rollover even with empty project files", () => {
    const parent = Thread.ref("batch");
    let delivered = "";
    const first = Thread.ref("first");
    const workers = Array.from({ length: 6 }, (_, index) => Thread.ref(`worker-${index}`));
    return Story.make({
      name: "small-wake",
      providers: { codex: { modelContextWindow: 8192 } },
      coordinator: { threadId: parent, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
      projectInstructions: "",
      projectMemory: "",
    })(
      Story.when(Thread.create(parent), Thread.send(parent, "delegate")),
      Story.turnStarts(parent),
      Story.emit(Provider.turnRunning(parent, 1500)),
      Story.when(Thread.delegate(parent, "first", { as: first, completionWake: "always" })),
      Story.turnStarts(first),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(first, "FIRST_RESULT")),
      Story.emit(Provider.turnCompleted(first)),
      Story.turnStarts(parent, /FIRST_RESULT/),
      ...workers.flatMap((child) => [
        Story.when(Thread.delegate(parent, "review", { as: child, title: "測".repeat(500) })),
        Story.turnStarts(child),
      ]),
      ...workers.flatMap((child, index) => [
        Story.emit(Provider.assistantMessage(child, `result ${index} ` + "x".repeat(490))),
        Story.emit(Provider.turnCompleted(child)),
        ...(index === 0
          ? [
              Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
              Story.fail(Provider.steerTurn, Provider.steerDeclined()),
            ]
          : []),
      ]),
      Story.emit(Provider.assistantMessage(parent, "PREVIOUS_RESULT")),
      Story.emit(Provider.turnCompleted(parent)),
      Story.turnStarts(parent, (text) => {
        delivered = text;
        assert.isAtMost(Buffer.byteLength(JSON.stringify(text)), 4096);
        assert.include(text, "task_status");
        assert.match(text, /Historical user.*delegate/s);
        assert.match(
          text,
          /You are the project coordinator.*Active and recent workers.*result \d/s,
        );
        assert.include(text, "t3_thread_read");
      }),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, ({ runs, messages, providerThreads }) => {
        assert.equal(runs[0]?.providerThreadId, runs[1]?.providerThreadId);
        assert.notEqual(runs[1]?.providerThreadId, runs[2]?.providerThreadId);
        const wake = messages.findLast((message) => message.delegatedCompletion?.concise)!;
        assert.lengthOf(wake.delegatedCompletion!.taskIds, workers.length);
        for (const taskId of wake.delegatedCompletion!.taskIds) assert.include(delivered, taskId);
        assert.isAbove(Buffer.byteLength(wake.text), 4096);
        const fresh = providerThreads.find((row) => row.id === runs[2]?.providerThreadId)!;
        assert.isUndefined(fresh.projectContextRevision);
        assert.isDefined(fresh.projectContextPreviewRevision);
      }),
    );
  });

  it.effect("rolls at the next autonomous wake after delivery on the owning session", () => {
    const parent = Thread.ref("autonomous");
    const a = Thread.ref("one");
    const b = Thread.ref("two");
    return Story.make({
      name: "autonomous",
      coordinator: { threadId: parent, tokenThreshold: 1000, rolloverOnCacheExpiry: false },
    })(
      Story.when(Thread.create(parent)),
      Story.when(Thread.send(parent, "plan")),
      Story.turnStarts(parent, /PROJECT_MAP.*plan/s),
      Story.emit(Provider.turnRunning(parent, 1500)),
      Story.when(Thread.delegate(parent, "first", { as: a, completionWake: "always" })),
      Story.turnStarts(a),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(a, "FIRST_RESULT")),
      Story.emit(Provider.turnCompleted(a)),
      Story.turnStarts(parent, /FIRST_RESULT/),
      Story.when(Thread.delegate(parent, "second", { as: b, completionWake: "always" })),
      Story.turnStarts(b),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(b, "SECOND_RESULT")),
      Story.emit(Provider.turnCompleted(b)),
      Story.turnStarts(parent, /PROJECT_MAP.*FIRST_RESULT.*SECOND_RESULT/s),
      Story.projection(parent, ({ runs }) => {
        assert.equal(runs[1]?.providerThreadId, runs[0]?.providerThreadId);
        assert.notEqual(runs[2]?.providerThreadId, runs[0]?.providerThreadId);
      }),
    );
  });

  const referenceStory = Story.make({
    name: "delegated-references",
    providers: { codex: { prefersMessageReferences: true } },
  });

  const taskReference = /^.*task_status .*"taskId":"node:delegated-task:[^"]+"}$/;

  it.effect("waits for an unread child steer before waking the parent", () => {
    const parent = Thread.ref("steer-parent");
    const child = Thread.ref("steer-child");
    return story(
      Story.runningTurn(parent, "delegate a review"),
      Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "DIFF_REVIEWED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /DIFF_REVIEWED/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(child, "review the follow-up")),
      Story.turnStarts(child, "review the follow-up"),
      Story.when(Thread.steer(child, "check the tests too")),
      Story.call(Provider.steerTurn, { threadId: child }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(child, { status: "pending" })),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(child, "check the tests too"),
      Story.projection(parent, (p) => {
        assert.lengthOf(p.subagents, 2);
        assert.isNull(p.subagents[1]?.result);
      }),
      Story.emit(Provider.assistantMessage(child, "TESTS_REVIEWED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /TESTS_REVIEWED/),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect(
    "wakes an idle parent when an async delegated child finishes and marks delivery delivered",
    () => {
      const parent = Thread.ref("wake-parent");
      const child = Thread.ref("wake-child");
      return referenceStory(
        Story.runningTurn(parent, "delegate a review"),
        Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /review diff/),

        // Parent finishes its own turn while the child is still running.
        Story.emit(Provider.turnCompleted(parent)),

        // Child produces its answer and completes -> continuation worker automatically wakes parent.
        Story.emit(Provider.assistantMessage(child, "FOUND_BUG_42")),
        Story.emit(Provider.turnCompleted(child)),

        Story.turnStarts(parent, taskReference),
        Story.emit(Provider.turnCompleted(parent)),

        Story.runs(parent, ["completed", "completed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.status, "completed");
          assert.equal(task.result, "FOUND_BUG_42");
          assert.equal(task.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "batches sibling completions into one queued wake, rewrites on partial ack, and cancels once all are acked",
    () => {
      const parent = Thread.ref("batch-parent");
      const first = Thread.ref("batch-first");
      const second = Thread.ref("batch-second");
      return referenceStory(
        Story.runningTurn(parent, "spawn two workers"),
        Story.when(Thread.delegate(parent, "worker one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /worker one/),

        Story.when(Thread.delegate(parent, "worker two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /worker two/),

        // First child finishes while parent is running; provider declines live steer -> queues wake.
        Story.emit(Provider.assistantMessage(first, "RESULT_ONE")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(Provider.steerTurn, {
          threadId: parent,
          text: taskReference,
          delegatedCompletion: true,
        }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),

        // Second child finishes while wake is queued -> batched into the same queued wake.
        Story.emit(Provider.assistantMessage(second, "RESULT_TWO")),
        Story.emit(Provider.turnCompleted(second)),

        Story.runs(parent, ["running", "queued"]),

        // Acknowledging the first child rewrites the queued wake to contain only the second child.
        Story.when(Thread.acknowledgeDelegated(parent, first)),
        Story.projection(parent, (p) => {
          const queuedWake = p.runs.find((r) => r.status === "queued");
          assert.isDefined(queuedWake);
          const wakeMessage = p.messages.find((m) => m.id === queuedWake.userMessageId);
          assert.isDefined(wakeMessage);
          assert.notInclude(wakeMessage.text, "RESULT_ONE");
          assert.include(wakeMessage.text, "RESULT_TWO");
        }),

        // Acknowledging the second child cancels the queued wake completely.
        Story.when(Thread.acknowledgeDelegated(parent, second)),
        Story.runs(parent, ["running", "cancelled"]),
        Story.projection(parent, (p) => {
          assert.isNull(p.runs[0]?.delegatedCompletion?.delivery ?? null);
        }),

        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect(
    "treats repeated acknowledge and dispose with distinct command IDs as idempotent no-ops and never revives disposed",
    () => {
      const parent = Thread.ref("idempotent-parent");
      const child = Thread.ref("idempotent-child");
      return story(
        Story.runningTurn(parent, "start task"),
        Story.when(Thread.delegate(parent, "child job", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /child job/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "DONE_JOB")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /DONE_JOB/),
        Story.emit(Provider.turnCompleted(parent)),

        // Repeated acknowledge stays acknowledged.
        Story.when(Thread.acknowledgeDelegated(parent, child)),
        Story.when(Thread.acknowledgeDelegated(parent, child)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "acknowledged");
        }),

        // Repeated dispose stays disposed, and a stale acknowledge after dispose never revives it.
        Story.when(Thread.disposeDelegated(parent, child)),
        Story.when(Thread.disposeDelegated(parent, child)),
        Story.when(Thread.acknowledgeDelegated(parent, child)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
        }),
      );
    },
  );

  it.effect.each(["interrupt", "stop"] as const)(
    "[#64596] a shared remote reply survives a turn interrupt but not Stop (%s)",
    (action) => {
      const parent = Thread.ref("shared-reply");
      const answer = RunId.make("run:answer");
      const stop = action === "stop";
      return story(
        Story.runningTurn(parent, "ask about docs"),
        Story.when(Thread.delegate(parent, "docs", { remoteChild })),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(parent, "ask about tests")),
        Story.turnStarts(parent),
        Story.when(Thread.delegate(parent, "tests", { remoteChild })),

        // Both follow-ups landed in one remote turn. The second caller claims its reply first.
        Story.when(Thread.completeRemoteDelegated(parent, 1, answer, "BOTH_DONE")),
        Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.when(Thread.completeRemoteDelegated(parent, 0, answer, "BOTH_DONE")),
        Story.when(Thread.interrupt(parent, { holdQueue: stop })),
        Story.turnInterrupts(parent),
        ...(stop
          ? []
          : [Story.turnStarts(parent, /BOTH_DONE/), Story.emit(Provider.turnCompleted(parent))]),
        Story.projection(parent, ({ subagents }) => {
          assert.deepEqual(
            subagents.map((task) => task.completionDelivery?.state),
            [stop ? "disposed" : "delivered", "disposed"],
          );
        }),
      );
    },
  );

  it.effect(
    "[#64596] an interrupted wake hands its shared remote reply back to its parent run",
    () => {
      const parent = Thread.ref("shared-wake-reply");
      const answer = RunId.make("run:answer");
      return story(
        Story.runningTurn(parent, "ask about docs and build"),
        Story.when(Thread.delegate(parent, "docs", { remoteChild })),
        Story.when(Thread.delegate(parent, "build", { remoteChild })),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(
          Thread.completeRemoteDelegated(parent, 1, RunId.make("run:build"), "BUILD_DONE"),
        ),
        Story.turnStarts(parent, /BUILD_DONE/),
        Story.when(Thread.delegate(parent, "tests", { remoteChild })),

        // The wake's own follow-up claims the reply that the first run also waits for.
        Story.when(Thread.completeRemoteDelegated(parent, 2, answer, "BOTH_DONE")),
        Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.when(Thread.completeRemoteDelegated(parent, 0, answer, "BOTH_DONE")),
        Story.when(Thread.interrupt(parent, { holdQueue: false })),
        Story.turnInterrupts(parent),
        Story.turnStarts(parent, /BOTH_DONE/),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect(
    "interrupting a completion wake disposes both cohorts and ignores late child results",
    () => {
      const parent = Thread.ref("interrupt-wake-parent");
      const round1 = Thread.ref("interrupt-wake-round1");
      const round2 = Thread.ref("interrupt-wake-round2");
      return story(
        Story.runningTurn(parent, "kick off round 1"),
        Story.when(Thread.delegate(parent, "round 1", { as: round1, completionWake: "always" })),
        Story.turnStarts(round1, /round 1/),
        Story.emit(Provider.turnCompleted(parent)),

        // Round 1 finishes -> wake run starts on parent and delegates round 2.
        Story.emit(Provider.assistantMessage(round1, "ROUND_1_DONE")),
        Story.emit(Provider.turnCompleted(round1)),
        Story.turnStarts(parent, /ROUND_1_DONE/),
        Story.when(Thread.delegate(parent, "round 2", { as: round2, completionWake: "always" })),
        Story.turnStarts(round2, /round 2/),

        // User interrupts the wake run -> both cohorts are stopped and both tasks are disposed.
        Story.when(Thread.interrupt(parent)),
        Story.turnInterrupts(parent),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.delegatedCompletion?.disposition, "stopped");
          assert.equal(p.runs[1]?.delegatedCompletion?.disposition, "stopped");
          assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
          assert.equal(p.subagents[1]?.completionDelivery?.state, "disposed");
        }),

        // Round 2 finishes later -> records result while staying disposed and never wakes parent.
        Story.emit(Provider.assistantMessage(round2, "LATE_ROUND_2")),
        Story.emit(Provider.turnCompleted(round2)),
        Story.runs(parent, ["completed", "interrupted"]),
        Story.projection(parent, (p) => {
          const late = p.subagents[1];
          assert.equal(late?.status, "completed");
          assert.equal(late?.completionDelivery?.state, "disposed");
        }),
      );
    },
  );

  it.effect.each([
    { action: "interrupting a later turn keeps", stop: false, rows: ["running"] },
    { action: "Stop on a later turn ends", stop: true, rows: ["interrupted"] },
  ])("[#64706] $action the row of a task an earlier turn delegated", ({ stop, rows }) => {
    const parent = Thread.ref(`interrupt-later-parent-${stop}`);
    const child = Thread.ref(`interrupt-later-child-${stop}`);
    return story(
      Story.runningTurn(parent, "delegate a review"),
      Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /review diff/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(parent, "something else")),
      Story.turnStarts(parent, "something else"),

      Story.when(Thread.interrupt(parent, { holdQueue: stop })),
      Story.turnInterrupts(parent),
      ...(stop ? [Story.turnInterrupts(child)] : []),
      Story.runs(parent, ["completed", "interrupted"]),
      Story.projection(parent, (p) => {
        assert.deepEqual(
          p.turnItems.flatMap((item) => (item.type === "subagent" ? [item.status] : [])),
          rows,
        );
      }),
      ...(stop
        ? []
        : [
            Story.emit(Provider.assistantMessage(child, "DIFF_REVIEWED")),
            Story.emit(Provider.turnCompleted(child)),
            Story.turnStarts(parent, /DIFF_REVIEWED/),
            Story.emit(Provider.turnCompleted(parent)),
          ]),
    );
  });

  it.effect("waits for a child's self-queued run before settling and waking the parent", () => {
    const parent = Thread.ref("self-queued-parent");
    const child = Thread.ref("self-queued-child");
    return story(
      Story.runningTurn(parent, "delegate multi-step child"),
      Story.when(Thread.delegate(parent, "step 1", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /step 1/),
      Story.emit(Provider.turnCompleted(parent)),

      // Child queues a follow-up on its own thread before finishing step 1.
      Story.when(Thread.queue(child, "step 2")),
      Story.emit(Provider.assistantMessage(child, "INTERMEDIATE_STEP_1")),
      Story.emit(Provider.turnCompleted(child)),

      // Step 2 starts on child; parent's delegated task is still running (not settled on step 1).
      Story.turnStarts(child, "step 2"),
      Story.projection(parent, (p) => {
        assert.notEqual(p.subagents[0]?.status, "completed");
      }),

      // Once step 2 finishes, child settles and wakes parent with step 2's final answer.
      Story.emit(Provider.assistantMessage(child, "FINAL_STEP_2")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /FINAL_STEP_2/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed", "completed"]),
    );
  });
});

/**
 * High-consequence regression guards migrated from DelegatedCompletionDelivery & RestartContinuation.
 */
describe("Regressions: Delegated Completion & Restart Recovery", () => {
  const autoContinueStory = Story.make({
    name: "delegated-restart-regressions-on",
    continueThreadsAfterServerUpdate: true,
  });

  const noContinueStory = Story.make({
    name: "delegated-restart-regressions-off",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "[PR #15323] holds a restart-cancelled child for its continuation's result before waking the parent",
    () => {
      const parent = Thread.ref("hold-child-parent");
      const child = Thread.ref("hold-child-worker");
      return autoContinueStory(
        Story.runningTurn(parent, "delegate resilient worker"),
        Story.when(Thread.delegate(parent, "deep audit", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /deep audit/),
        Story.emit(Provider.turnCompleted(parent)),

        // Server restarts while child is running -> child continues; parent does NOT prematurely settle it.
        Story.reconcile("startup"),
        Story.turnStarts(child),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "running");
          assert.equal(p.runs.length, 1);
        }),

        // Continuation finishes -> parent wakes with the continuation's result.
        Story.emit(Provider.assistantMessage(child, "RESUMED_AUDIT_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /RESUMED_AUDIT_RESULT/),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect(
    "[#63204] holds a follow-up whose awaited command a restart cut after a later follow-up",
    () => {
      const parent = Thread.ref("cut-wait-parent");
      const child = Thread.ref("cut-wait-child");
      return autoContinueStory(
        Story.runningTurn(parent, "delegate the build"),
        Story.when(Thread.delegate(parent, "get ready", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /get ready/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "READY")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /READY/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.send(child, "build and wait")),
        Story.turnStarts(child, "build and wait"),
        Story.emit(
          Provider.backgroundTasks(child, [{ taskId: "build", kind: "command", awaited: true }]),
        ),
        Story.emit(Provider.assistantMessage(child, "INTERIM")),
        Story.emit(Provider.turnCompleted(child)),

        Story.when(Thread.send(child, "one more note")),
        Story.turnStarts(child, "one more note"),
        Story.emit(Provider.assistantMessage(child, "NOTED")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /NOTED/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.reconcile("startup"),
        Story.turnStarts(child, /build/),
        Story.projection(parent, (p) => {
          assert.deepEqual(
            p.subagents.map((task) => task.result),
            ["READY", null, "NOTED"],
          );
        }),
        Story.emit(Provider.assistantMessage(child, "FINAL")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /FINAL/),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect.each([
    { asked: "only the first follow-up", first: { required: ["built"] }, second: undefined },
    { asked: "only the second follow-up", first: undefined, second: { required: ["note"] } },
  ])(
    "[#65222] a cut command's rerun owes its own follow-up's result when $asked asked for one",
    ({ first, second }) => {
      const parent = Thread.ref("cut-schema-parent");
      const child = Thread.ref("cut-schema-child");
      return autoContinueStory(
        Story.runningTurn(parent, "delegate the build"),
        Story.when(Thread.delegate(parent, "get ready", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /get ready/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "READY")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /READY/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(
          Thread.send(child, "build and wait", first === undefined ? {} : { outputSchema: first }),
        ),
        Story.turnStarts(child, /build and wait/),
        Story.emit(
          Provider.backgroundTasks(child, [{ taskId: "build", kind: "command", awaited: true }]),
        ),
        Story.emit(Provider.assistantMessage(child, "INTERIM")),
        Story.emit(Provider.turnCompleted(child)),

        Story.when(
          Thread.send(child, "one more note", second === undefined ? {} : { outputSchema: second }),
        ),
        Story.turnStarts(child, /one more note/),
        Story.emit(Provider.assistantMessage(child, "NOTED")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /NOTED/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.reconcile("startup"),
        Story.turnStarts(child, /build/),
        Story.projection(child, (p) => {
          const rerun = p.runs.find((run) => run.restartContinuationOfRunId !== undefined);
          assert.isDefined(rerun);
          assert.deepEqual(rerun.outputSchema, first);
        }),
        Story.emit(Provider.assistantMessage(child, "FINAL")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /FINAL/),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect("[PR #15323] settles a restart-cancelled child when continuation is disabled", () => {
    const parent = Thread.ref("no-cont-child-parent");
    const child = Thread.ref("no-cont-child-worker");
    return noContinueStory(
      Story.runningTurn(parent, "delegate worker"),
      Story.when(Thread.delegate(parent, "work", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /work/),
      Story.emit(Provider.turnCompleted(parent)),

      // Restart with continuation disabled cancels child -> child settles and wakes parent.
      Story.reconcile("startup"),
      Story.turnStarts(parent),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        assert.notEqual(p.subagents[0]?.status, "running");
      }),
    );
  });

  it.effect(
    "stopping a delegated child with a queued message does not report the task ended until discarded",
    () => {
      const parent = Thread.ref("stop-race-parent");
      const child = Thread.ref("stop-race-child");
      return noContinueStory(
        Story.runningTurn(parent, "Delegate the work"),
        Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(parent)),

        // User queues a follow-up in the child pane, then presses Stop there.
        Story.when(
          Thread.queue(child, "Actually, do it this way"),
          Thread.interrupt(child, { holdQueue: true }),
        ),
        Story.turnInterrupts(child),
        Story.runs(child, ["interrupted", "queued:held"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.notInclude(["completed", "failed", "cancelled", "interrupted"], task.status);
          assert.isFalse(
            p.messages.some((message) => message.delegatedCompletion?.taskIds.includes(task.id)),
          );
        }),

        // Discarding the held message leaves the stopped run as the task's result.
        Story.when(Thread.cancelQueued(child)),
        Story.turnStarts(parent),
        Story.emit(Provider.turnCompleted(parent)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "interrupted");
        }),
      );
    },
  );

  it.effect(
    "stopping a usage-limited delegated child with a queued agent follow-up settles the parent task",
    () => {
      const parent = Thread.ref("stop-limit-agent-parent");
      const child = Thread.ref("stop-limit-agent-child");
      return noContinueStory(
        Story.runningTurn(parent, "Delegate the work"),
        Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(parent)),

        // An agent follow-up (no delegatedTaskId) is queued while the child hits its usage limit.
        Story.when(
          Thread.queue(child, "Check one more case", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        Story.emit(
          Provider.turnFailed(child, {
            message: "Usage limit reached",
            class: "usage_limit",
            code: "usage_limit",
            resetInMs: 60 * 60_000,
          }),
        ),
        Story.runs(child, ["failed", "queued"]),

        // Stopping the child holds the queued agent run, so the parent must receive the failure.
        Story.when(Thread.stop(child)),
        Story.runs(child, ["failed", "queued:held"]),
        Story.turnStarts(parent),
        Story.emit(Provider.turnCompleted(parent)),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.status, "failed");
          assert.isTrue(
            p.messages.some((message) => message.delegatedCompletion?.taskIds.includes(task.id)),
          );
        }),
      );
    },
  );

  it.effect("a delegated child that fails to start reaches its parent after a failed read", () => {
    const parent = Thread.ref("terminal-retry-parent");
    const child = Thread.ref("terminal-retry-child");
    const childError = "Failed to initialize session: No space left on device";
    let failNextRead = false;
    const retryStory = Story.make({
      name: "delegated-terminal-retry",
      providers: { codex: { driver: "codex", scriptEnsureThread: true } },
      wrapProjectionStore: (store) => ({
        ...store,
        getThreadRecords: Effect.fn("test.getThreadRecords")(function* (threadId, fields, filter) {
          if (failNextRead && filter?.subagentChildThreadIds !== undefined) {
            failNextRead = false;
            return yield* new ProjectionStore.ProjectionStoreReadError({ threadId });
          }
          return yield* store.getThreadRecords(threadId, fields, filter);
        }),
      }),
    });
    return retryStory(
      Story.when(Thread.create(parent), Thread.send(parent, "Delegate a review")),
      Story.call(Provider.ensureThread, { threadId: parent }),
      Story.succeed(Provider.ensureThread),
      Story.turnStarts(parent, "Delegate a review"),

      Story.when(
        Thread.delegate(parent, "Review the change", { as: child, completionWake: "always" }),
      ),
      Story.call(Provider.ensureThread, { threadId: child }),
      Story.projection(parent, () => {
        failNextRead = true;
      }),
      // Child startup attempts fail until retries exhaust, and the first parent lookup fails once.
      Story.fail(Provider.ensureThread, Provider.ensureThreadError(new Error(childError))),
      ...[1, 2, 4, 8].flatMap((seconds) => [
        Story.advance(`${seconds} seconds`),
        Story.call(Provider.ensureThread, { threadId: child }),
        Story.fail(Provider.ensureThread, Provider.ensureThreadError(new Error(childError))),
      ]),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("30 seconds"),

      Story.turnStarts(parent),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        assert.isFalse(failNextRead, "the injected read failed once");
        const task = p.subagents[0];
        assert.isDefined(task);
        assert.equal(task.status, "failed");
        assert.equal(task.result, childError);
        assert.isTrue(
          p.messages.some((message) => message.delegatedCompletion?.taskIds.includes(task.id)),
        );
      }),
    );
  });

  it.effect(
    "retries a delegated completion wake after backoff when the delivery run fails before its prompt lands",
    () => {
      const parent = Thread.ref("wake-retry-parent");
      const child = Thread.ref("wake-retry-child");
      const startStory = Story.make({ name: "delegated-wake-start-retry" });
      return startStory(
        Story.runningTurn(parent, "Delegate work"),
        Story.when(Thread.delegate(parent, "Run checks", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /Run checks/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "CHECKS_PASSED")),
        Story.emit(Provider.turnCompleted(child)),

        // First wake run fails before the provider accepts the prompt.
        Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
        Story.fail(Provider.startTurn, Provider.startError("transient session busy")),

        // Still claimed (not falsely marked delivered) while waiting for backoff.
        Story.runs(parent, ["completed", "failed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.completionDelivery?.state, "claimed");
        }),

        // After 5s backoff, the retry wake starts and delivers the child result.
        Story.advance("5 seconds"),
        Story.turnStarts(parent, /CHECKS_PASSED/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.runs(parent, ["completed", "failed", "completed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "stops retrying a delegated completion wake after the retry budget is exhausted",
    () => {
      const parent = Thread.ref("wake-retry-cap-parent");
      const child = Thread.ref("wake-retry-cap-child");
      const capStory = Story.make({ name: "delegated-wake-start-retry-cap" });
      return capStory(
        Story.runningTurn(parent, "Delegate work"),
        Story.when(Thread.delegate(parent, "Run checks", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /Run checks/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "CHECKS_PASSED")),
        Story.emit(Provider.turnCompleted(child)),

        // Attempt 1 fails -> 5s backoff.
        Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("transient failure 1", { refusedBeforePrompt: true }),
        ),
        Story.advance("5 seconds"),

        // Attempt 2 fails -> 30s backoff.
        Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("transient failure 2", { refusedBeforePrompt: true }),
        ),
        Story.advance("30 seconds"),

        // Attempt 3 fails -> budget exhausted, no further retry.
        Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("transient failure 3", { refusedBeforePrompt: true }),
        ),
        Story.advance("10 minutes"),

        Story.runs(parent, ["completed", "failed", "failed", "failed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "does not retry a delegated completion wake that failed after the provider accepted its prompt",
    () => {
      const parent = Thread.ref("wake-delivered-fail-parent");
      const child = Thread.ref("wake-delivered-fail-child");
      const deliveredFailStory = Story.make({ name: "delegated-wake-delivered-fail" });
      return deliveredFailStory(
        Story.runningTurn(parent, "Delegate work"),
        Story.when(Thread.delegate(parent, "Run checks", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /Run checks/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "CHECKS_PASSED")),
        Story.emit(Provider.turnCompleted(child)),

        Story.turnStarts(parent, /CHECKS_PASSED/),
        Story.emit(Provider.turnFailed(parent, { message: "mid-turn provider failure" })),
        Story.advance("1 minute"),

        Story.runs(parent, ["completed", "failed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect("keeps a finished delegate's session until its detached command ends", () => {
    let commandRunning = true;
    const detachedCommandStory = Story.make({
      name: "delegate-detached-command",
      providers: {
        codex: {
          capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
          backgroundTasksEndWithProcess: true,
          idleTimeoutMs: 30 * 60_000,
          hasPendingBackgroundWork: Effect.succeed(false),
          hasRunningDetachedCommand: Effect.sync(() => commandRunning),
        },
      },
    });
    const parent = Thread.ref("detached-command-parent");
    const child = Thread.ref("detached-command-child");
    return detachedCommandStory(
      Story.runningTurn(parent, "delegate a build"),
      Story.when(Thread.delegate(parent, "start build", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /start build/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(
        Provider.turnItem(child, {
          id: "build",
          type: "command_execution",
          status: "running",
          input: "make",
        }),
      ),
      Story.emit(Provider.assistantMessage(child, "BUILD_STARTED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /BUILD_STARTED/),
      Story.emit(Provider.turnCompleted(parent)),

      Story.when(Thread.autoSettle(child)),
      Story.rejected("OrchestratorDispatchError", /still has a running background command/),
      Story.projection(child, (p) => {
        assert.isNull(p.thread.settledAt);
        assert.lengthOf(p.providerSessions, 1);
        commandRunning = false;
      }),
      Story.when(Thread.autoSettle(child)),
      Story.projection(child, (p) => {
        assert.isNotNull(p.thread.settledAt);
        assert.isEmpty(p.providerSessions);
      }),
    );
  });
});
