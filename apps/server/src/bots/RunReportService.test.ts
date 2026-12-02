import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { BotRunReportError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { Workflows } from "../workflows/Workflows.ts";
import * as RunReportService from "./RunReportService.ts";

const publishInput = {
  dedupeKey: "scheduled_task:task-1:2026-01-01T00:00:00.000Z:delivered",
  sourceKind: "scheduled_task" as const,
  sourceId: "task-1",
  title: "Nightly sweep",
  outcome: "delivered" as const,
  summary: "Shipped three fixes.",
  evidence: [{ label: "Thread", kind: "thread" as const, reference: "thread-1" }],
};

// Workflows and the workflow store are stubbed: the service only answers or
// resumes the exact run the report points at, and the workflow subscription
// is inert without store events.
const workflowsTest = Layer.succeed(Workflows, {
  answer: () => Effect.void,
  resume: () => Effect.void,
  watch: Stream.never,
} as unknown as Workflows["Service"]);

const withService = <A, E>(
  enabled: boolean,
  body: Effect.Effect<
    A,
    E,
    RunReportService.RunReportService | FileSystem.FileSystem | Path.Path | Scope.Scope
  >,
  workflowsLayer: Layer.Layer<Workflows> = workflowsTest,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "simplycode-run-reports-" });
    return yield* body.pipe(
      Effect.provide(
        RunReportService.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              ServerConfig.layerTest(process.cwd(), baseDir),
              ServerSettingsService.layerTest({ botRunReportsEnabled: enabled }),
              workflowsLayer,
            ),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("does not write files or emit notifications when the flag is off", () =>
  withService(
    false,
    Effect.gen(function* () {
      const service = yield* RunReportService.RunReportService;
      const path = yield* Path.Path;
      const exit = yield* Effect.exit(service.publish(publishInput));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(exit.cause.toString()).toContain("BotRunReportError");
      }
      const listed = yield* service.list({});
      expect(listed.reports).toHaveLength(0);
      void path;
      void BotRunReportError;
    }),
  ),
);

it.effect("publishes reports of every outcome and lists them newest first", () =>
  withService(
    true,
    Effect.gen(function* () {
      const service = yield* RunReportService.RunReportService;
      for (const outcome of ["delivered", "nothing_new", "needs_you", "failed"] as const) {
        const result = yield* service.publish({
          ...publishInput,
          dedupeKey: `key:${outcome}`,
          outcome,
        });
        expect(result.deduped).toBe(false);
        expect(result.report.outcome).toBe(outcome);
      }
      const listed = yield* service.list({});
      expect(listed.reports).toHaveLength(4);
    }),
  ),
);

it.effect("persists reports to disk as json files", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "simplycode-run-reports-" });
    const path = yield* Path.Path;
    yield* Effect.gen(function* () {
      const service = yield* RunReportService.RunReportService;
      const published = yield* service.publish(publishInput);
      const file = path.join(baseDir, "run-reports", `${published.report.id}.json`);
      const raw = yield* fs.readFileString(file);
      expect(raw).toContain("Nightly sweep");
      // A fresh listing reads back everything that was written.
      const listed = yield* service.list({});
      expect(listed.reports).toHaveLength(1);
      expect(listed.reports[0]?.evidence[0]?.reference).toBe("thread-1");
    }).pipe(
      Effect.provide(
        RunReportService.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              ServerConfig.layerTest(process.cwd(), baseDir),
              ServerSettingsService.layerTest({ botRunReportsEnabled: true }),
              workflowsTest,
            ),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("nothing_new sends zero notifications and keeps notifiedAt null", () =>
  withService(
    true,
    Effect.gen(function* () {
      const service = yield* RunReportService.RunReportService;
      const result = yield* service.publish({ ...publishInput, outcome: "nothing_new" });
      expect(result.report.notifiedAt).toBeNull();
    }),
  ),
);

it.effect("stamps notifiedAt once for outcomes worth a notification", () =>
  withService(
    true,
    Effect.gen(function* () {
      const service = yield* RunReportService.RunReportService;
      const result = yield* service.publish(publishInput);
      expect(result.report.notifiedAt).not.toBeNull();
    }),
  ),
);

it.effect("dedupes on publish: one report, one notification", () =>
  withService(
    true,
    Effect.gen(function* () {
      const service = yield* RunReportService.RunReportService;
      const first = yield* service.publish(publishInput);
      const second = yield* service.publish(publishInput);
      expect(second.deduped).toBe(true);
      expect(second.report.id).toBe(first.report.id);
      const listed = yield* service.list({});
      expect(listed.reports).toHaveLength(1);
    }),
  ),
);

it.effect("resumes the exact workflow run the report points at", () =>
  Effect.gen(function* () {
    const answered: Array<{ runId: string; name: string }> = [];
    const resumed: Array<string> = [];
    const workflowsSpy = Layer.succeed(Workflows, {
      answer: (runId: string, name: string) =>
        Effect.sync(() => {
          answered.push({ runId, name });
        }),
      resume: (runId: string) =>
        Effect.sync(() => {
          resumed.push(runId);
        }),
      watch: Stream.never,
    } as unknown as Workflows["Service"]);

    yield* withService(
      true,
      Effect.gen(function* () {
        const service = yield* RunReportService.RunReportService;
        const question = yield* service.publish({
          ...publishInput,
          dedupeKey: "key:question",
          outcome: "needs_you" as const,
          resumeTarget: { kind: "workflow_question" as const, runId: "run-1", questionName: "q1" },
        });
        const result = yield* service.resume({ reportId: question.report.id, choice: "yes" });
        expect(result).toMatchObject({ resumed: true, runId: "run-1" });

        const paused = yield* service.publish({
          ...publishInput,
          dedupeKey: "key:paused",
          outcome: "needs_you" as const,
          resumeTarget: { kind: "workflow_paused" as const, runId: "run-2" },
        });
        const pausedResult = yield* service.resume({ reportId: paused.report.id });
        expect(pausedResult).toMatchObject({ resumed: true, runId: "run-2" });

        const approval = yield* service.publish({
          ...publishInput,
          dedupeKey: "key:approval",
          outcome: "needs_you" as const,
          resumeTarget: { kind: "thread_approval" as const, threadId: "thread-9" as never },
        });
        const approvalResult = yield* service.resume({ reportId: approval.report.id });
        expect(approvalResult).toMatchObject({ resumed: true, threadId: "thread-9" });
        expect(approvalResult.runId).toBeUndefined();
      }),
      workflowsSpy,
    );
    expect(answered).toEqual([{ runId: "run-1", name: "q1" }]);
    expect(resumed).toEqual(["run-2"]);
  }),
);

it.effect("publishes a needs_you question report for runs with open questions", () =>
  Effect.gen(function* () {
    const snapshot = {
      workflows: [],
      runs: [
        {
          runId: "run-q1",
          workflow: "nightly",
          key: null,
          version: 1,
          title: "Nightly sweep",
          status: "waiting",
          detail: null,
          result: null,
          pauses: 0,
          retired: false,
          resumesAt: null,
          parentRunId: null,
          parentStep: null,
          startedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          endedAt: null,
        },
      ],
      questions: [
        {
          runId: "run-q1",
          name: "ship-it",
          request: { title: "Ship the release?" },
          askedAt: "2026-01-01T00:00:00.000Z",
          thread: { threadId: "thread-q1", environmentId: null },
        },
      ],
    };
    const workflowsWithQuestion = Layer.succeed(Workflows, {
      answer: () => Effect.void,
      resume: () => Effect.void,
      watch: Stream.make(snapshot),
    } as unknown as Workflows["Service"]);

    yield* withService(
      true,
      Effect.gen(function* () {
        const service = yield* RunReportService.RunReportService;
        const found = yield* service.subscribeList({}).pipe(
          Stream.filter((listed) =>
            listed.reports.some(
              (report) => report.dedupeKey === "workflow:run-q1:question:ship-it",
            ),
          ),
          Stream.runHead,
        );
        expect(found._tag).toBe("Some");
        if (found._tag !== "Some") return;
        const report = found.value.reports.find(
          (candidate) => candidate.dedupeKey === "workflow:run-q1:question:ship-it",
        );
        expect(report?.outcome).toBe("needs_you");
        expect(report?.summary).toBe("Ship the release?");
        expect(report?.resumeTarget).toMatchObject({
          kind: "workflow_question",
          runId: "run-q1",
          questionName: "ship-it",
        });
        expect(report?.evidence.some((entry) => entry.reference === "thread-q1")).toBe(true);
      }),
      workflowsWithQuestion,
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
