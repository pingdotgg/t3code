import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  type ParallelWorkWarning,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { describe, expect, it } from "vite-plus/test";

import { parallelWorkCards } from "./parallelWorkCards.ts";

const environmentId = EnvironmentId.make("env");
const projectId = ProjectId.make("project");

const shell = (id: string, overrides: Partial<EnvironmentThreadShell> = {}) =>
  ({
    environmentId,
    id: ThreadId.make(id),
    title: id,
    updatedAt: "2026-12-12T00:00:00.000Z",
    archivedAt: null,
    settledAt: null,
    deletedAt: null,
    ...overrides,
  }) as EnvironmentThreadShell;

const warning = (
  level: ParallelWorkWarning["level"],
  left: ReadonlyArray<string>,
  right: ReadonlyArray<string>,
): ParallelWorkWarning => ({
  key: TrimmedNonEmptyString.make("pw:1"),
  level,
  repositoryLabel: "repo",
  sides: [
    {
      checkoutPath: TrimmedNonEmptyString.make("/a"),
      branch: "a",
      threads: left.map((id) => ({ threadId: ThreadId.make(id), projectId, title: id })),
    },
    {
      checkoutPath: TrimmedNonEmptyString.make("/b"),
      branch: "b",
      threads: right.map((id) => ({ threadId: ThreadId.make(id), projectId, title: id })),
    },
  ],
  paths: [
    { path: "x.ts", level },
    { path: "y.ts", level: "shared_path" },
  ],
  detectedAt: "2026-12-12T00:00:00.000Z",
});

const shells = (...list: EnvironmentThreadShell[]) =>
  new Map(list.map((entry) => [`${entry.environmentId}:${entry.id}`, entry]));

describe("parallelWorkCards", () => {
  it("shows decisions only, deduplicated, with the newest live thread per checkout", () => {
    const cards = parallelWorkCards({
      environmentId,
      warnings: [
        warning("overlapping_edits", ["a1", "a2"], ["b1"]),
        warning("overlapping_edits", ["a1"], ["b1"]),
        { ...warning("shared_path", ["a1"], ["b1"]), key: TrimmedNonEmptyString.make("pw:2") },
      ],
      shellByKey: shells(
        shell("a1"),
        shell("a2", { updatedAt: "2026-12-12T01:00:00.000Z" }),
        shell("b1"),
      ),
      dismissed: new Set(),
    });
    expect(cards).toHaveLength(1);
    expect(cards[0]!.left.id).toBe("a2");
    expect(cards[0]!.right.id).toBe("b1");
    expect(cards[0]!.paths.map((path) => path.path)).toEqual(["x.ts"]);
  });

  it("clears when a side finished, and a dismissed card returns once it changes", () => {
    const live = shells(shell("a1"), shell("b1"));
    expect(
      parallelWorkCards({
        environmentId,
        warnings: [warning("conflict", ["a1"], ["b1"])],
        shellByKey: shells(shell("a1"), shell("b1", { settledAt: "2026-12-12T02:00:00.000Z" })),
        dismissed: new Set(),
      }),
    ).toEqual([]);
    const [card] = parallelWorkCards({
      environmentId,
      warnings: [warning("overlapping_edits", ["a1"], ["b1"])],
      shellByKey: live,
      dismissed: new Set(),
    });
    const dismissed = new Set([card!.dismissKey]);
    expect(
      parallelWorkCards({
        environmentId,
        warnings: [warning("overlapping_edits", ["a1"], ["b1"])],
        shellByKey: live,
        dismissed,
      }),
    ).toEqual([]);
    expect(
      parallelWorkCards({
        environmentId,
        warnings: [warning("conflict", ["a1"], ["b1"])],
        shellByKey: live,
        dismissed,
      }),
    ).toHaveLength(1);
  });
});
