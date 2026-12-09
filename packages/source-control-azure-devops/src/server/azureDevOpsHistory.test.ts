import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsIssueTracker from "./AzureDevOpsIssueTracker.ts";
import { decodeHistoryPage } from "./azureDevOpsHistory.ts";

const encode = (value: unknown) => JSON.stringify(value);

/** Three updates as Azure answers them: created, moved on the board, then moved sprint. */
const UPDATES = {
  value: [
    {
      id: 1,
      rev: 1,
      revisedDate: "2026-11-02T09:00:00Z",
      fields: {
        "System.ChangedDate": { newValue: "2026-11-01T09:00:00Z" },
        "System.State": { newValue: "New" },
        "System.BoardColumn": { newValue: "To Do" },
        "System.IterationPath": { newValue: "Web App\\Sprint 6" },
        "Microsoft.VSTS.Scheduling.StoryPoints": { newValue: 3 },
      },
    },
    {
      id: 2,
      rev: 2,
      revisedDate: "2026-11-05T09:00:00Z",
      fields: {
        "System.ChangedDate": {
          oldValue: "2026-11-01T09:00:00Z",
          newValue: "2026-11-02T09:00:00Z",
        },
        "System.State": { oldValue: "New", newValue: "Active" },
        "System.BoardColumn": { oldValue: "To Do", newValue: "Doing" },
        "System.AssignedTo": {
          newValue: { uniqueName: "theo@acme.test", displayName: "Theo" },
        },
        "Microsoft.VSTS.Scheduling.StoryPoints": { oldValue: 3, newValue: 5 },
      },
    },
    {
      id: 3,
      rev: 3,
      revisedDate: "9999-01-01T00:00:00Z",
      fields: {
        "System.ChangedDate": {
          oldValue: "2026-11-02T09:00:00Z",
          newValue: "2026-11-05T09:00:00Z",
        },
        "System.IterationPath": { oldValue: "Web App\\Sprint 6", newValue: "Web App\\Sprint 7" },
        // A title edit is not replayed.
        "System.Title": { oldValue: "a", newValue: "b" },
      },
    },
  ],
};

describe("decodeHistoryPage", () => {
  it("reads state, column, sprint and assignee steps, the first from null", () => {
    const page = decodeHistoryPage(encode(UPDATES));
    expect(Result.isSuccess(page)).toBe(true);
    if (!Result.isSuccess(page)) return;
    expect(page.success.count).toBe(3);
    expect(page.success.storyPoints).toBe(5);
    expect(page.success.transitions).toEqual([
      { at: "2026-11-01T09:00:00Z", field: "state", from: null, to: "New" },
      { at: "2026-11-01T09:00:00Z", field: "boardColumn", from: null, to: "To Do" },
      { at: "2026-11-01T09:00:00Z", field: "iteration", from: null, to: "Web App\\Sprint 6" },
      { at: "2026-11-02T09:00:00Z", field: "state", from: "New", to: "Active" },
      { at: "2026-11-02T09:00:00Z", field: "boardColumn", from: "To Do", to: "Doing" },
      { at: "2026-11-02T09:00:00Z", field: "assignee", from: null, to: "theo@acme.test" },
      {
        at: "2026-11-05T09:00:00Z",
        field: "iteration",
        from: "Web App\\Sprint 6",
        to: "Web App\\Sprint 7",
      },
    ]);
  });

  it("reads an older organization's board column from its Kanban field", () => {
    const page = decodeHistoryPage(
      encode({
        value: [
          {
            id: 4,
            revisedDate: "2026-11-03T00:00:00Z",
            fields: {
              "WEF_6CB13023A74B4E5B8F3E0B1E4E2B1A10_Kanban.Column": {
                oldValue: "Doing",
                newValue: "Review",
              },
            },
          },
        ],
      }),
    );
    expect(Result.isSuccess(page) && page.success.transitions).toEqual([
      // Without a changed date the update falls back to its revised date.
      { at: "2026-11-03T00:00:00Z", field: "boardColumn", from: "Doing", to: "Review" },
    ]);
  });

  it("skips an update it cannot read and keeps Effort apart from story points", () => {
    const page = decodeHistoryPage(
      encode({
        value: [
          { nonsense: true },
          {
            id: 1,
            revisedDate: "2026-11-03T00:00:00Z",
            fields: { "Microsoft.VSTS.Scheduling.Effort": { newValue: 8 } },
          },
        ],
      }),
    );
    expect(Result.isSuccess(page) && page.success).toEqual({
      count: 2,
      transitions: [],
      effort: 8,
    });
  });

  it("fails on an answer that is not JSON", () => {
    expect(Result.isFailure(decodeHistoryPage("<html>"))).toBe(true);
  });
});

function tracker(onExecute: (args: ReadonlyArray<string>) => string) {
  return AzureDevOpsIssueTracker.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeFileSystem.layer,
        Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({
          execute: ({ args }) =>
            Effect.sync(() => TestSourceControlHost.processOutput(onExecute(args))),
        }),
      ),
    ),
  );
}

const SCOPE = { cwd: "/w", host: "dev.azure.com", scope: "acme/Web App" };
const idOf = (args: ReadonlyArray<string>) =>
  Number(args.find((arg) => arg.startsWith("id="))?.slice(3));

describe("AzureDevOpsIssueTracker.getHistory", () => {
  it.effect("reads each item's updates once per change, with GETs only", () =>
    Effect.gen(function* () {
      const seen: string[][] = [];
      const api = yield* tracker((args) => {
        seen.push([...args]);
        expect(args[args.indexOf("--resource") + 1]).toBe("updates");
        return encode(UPDATES);
      });
      const items = [
        { key: "7", changedAt: "2026-11-05T09:00:00Z" },
        { key: "8", changedAt: "2026-11-05T09:00:00Z" },
        // Not a work item id, and a repeat: neither is read.
        { key: "abc" },
        { key: "7", changedAt: "2026-11-05T09:00:00Z" },
      ];
      const first = yield* api.getHistory!({ ...SCOPE, items });
      expect(first.unavailable).toEqual([]);
      expect(first.items.map((item) => item.key)).toEqual(["7", "8"]);
      expect(first.items[0]).toMatchObject({ revisionCount: 3, storyPoints: 5 });
      expect(seen).toHaveLength(2);
      for (const args of seen) {
        expect(args).not.toContain("--http-method");
        expect(args).not.toContain("--in-file");
      }

      // Unchanged items come from the copy; a changed one is read again.
      yield* api.getHistory!({ ...SCOPE, items: items.slice(0, 2) });
      expect(seen).toHaveLength(2);
      yield* api.getHistory!({
        ...SCOPE,
        items: [{ key: "8", changedAt: "2026-11-06T00:00:00Z" }],
      });
      expect(seen).toHaveLength(3);
      expect(idOf(seen[2]!)).toBe(8);
    }),
  );

  it.effect("counts an item it cannot read as unavailable without failing the rest", () =>
    Effect.gen(function* () {
      const api = yield* tracker((args) => (idOf(args) === 9 ? "<html>" : encode(UPDATES)));
      const result = yield* api.getHistory!({
        ...SCOPE,
        items: [{ key: "7" }, { key: "9" }],
      });
      expect(result.items.map((item) => item.key)).toEqual(["7"]);
      expect(result.unavailable).toEqual(["9"]);
    }),
  );

  it.effect("fails when no item can be read at all", () =>
    Effect.gen(function* () {
      const api = yield* tracker(() => "<html>");
      const exit = yield* Effect.exit(api.getHistory!({ ...SCOPE, items: [{ key: "7" }] }));
      expect(exit._tag).toBe("Failure");
    }),
  );

  it.effect("reads at most 300 items", () =>
    Effect.gen(function* () {
      let reads = 0;
      const api = yield* tracker(() => {
        reads += 1;
        return encode({ value: [] });
      });
      const items = Array.from({ length: 320 }, (_, index) => ({ key: String(index + 1) }));
      const result = yield* api.getHistory!({ ...SCOPE, items });
      expect(result.items).toHaveLength(300);
      expect(reads).toBe(300);
    }),
  );

  it.effect("follows a full page of updates to the next one", () =>
    Effect.gen(function* () {
      const skips: Array<string | undefined> = [];
      const api = yield* tracker((args) => {
        const skip = args.find((arg) => arg.startsWith("$skip="));
        skips.push(skip);
        const count = skip === undefined ? 100 : 1;
        return encode({
          value: Array.from({ length: count }, (_, index) => ({
            id: index + 1,
            revisedDate: "2026-11-03T00:00:00Z",
            fields: {},
          })),
        });
      });
      const result = yield* api.getHistory!({ ...SCOPE, items: [{ key: "7" }] });
      expect(skips).toEqual([undefined, "$skip=100"]);
      expect(result.items[0]?.revisionCount).toBe(101);
    }),
  );

  it.effect("runs at most four reads at once across calls arriving together", () =>
    Effect.gen(function* () {
      let inFlight = 0;
      let most = 0;
      const api = yield* AzureDevOpsIssueTracker.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeFileSystem.layer,
            Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({
              execute: () =>
                Effect.gen(function* () {
                  inFlight += 1;
                  most = Math.max(most, inFlight);
                  // Hand the scheduler over a few times so other reads could start meanwhile.
                  for (let turn = 0; turn < 5; turn += 1) yield* Effect.yieldNow;
                  inFlight -= 1;
                  return TestSourceControlHost.processOutput(encode({ value: [] }));
                }),
            }),
          ),
        ),
      );
      const batch = (from: number) =>
        api.getHistory!({
          ...SCOPE,
          items: Array.from({ length: 10 }, (_, index) => ({ key: String(from + index) })),
        });
      yield* Effect.all([batch(1), batch(11), batch(21)], { concurrency: "unbounded" });
      expect(most).toBeLessThanOrEqual(4);
      expect(most).toBeGreaterThan(1);
    }),
  );
});
