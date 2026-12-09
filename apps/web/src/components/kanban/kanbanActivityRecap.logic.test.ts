import { describe, expect, it } from "vite-plus/test";

import { activityRecap } from "./kanbanActivityRecap.logic";
import type { KanbanActivityEntry } from "./kanbanStore";

const entry = (
  id: string,
  at: string,
  kind: KanbanActivityEntry["kind"],
  title: string,
): KanbanActivityEntry => ({ id, at, kind, title, text: "" });

describe("activityRecap", () => {
  const now = new Date("2026-12-09T09:00:00").getTime();

  it("groups what happened since the last visit by kind, without moved cards", () => {
    const recap = activityRecap(
      [
        entry("1", "2026-12-08T18:00:00.000Z", "feedback", "Fix login"),
        entry("2", "2026-12-08T19:00:00.000Z", "feedback", "Fix login"),
        entry("3", "2026-12-08T20:00:00.000Z", "done", "Refactor"),
        entry("4", "2026-12-08T20:30:00.000Z", "moved", "Refactor"),
        entry("5", "2026-12-08T10:00:00.000Z", "failed", "Old pipeline"),
      ],
      "2026-12-08T17:00:00.000Z",
      now,
    );
    expect(recap?.groups).toEqual([
      { kind: "feedback", titles: ["Fix login"] },
      { kind: "done", titles: ["Refactor"] },
    ]);
  });

  it("returns nothing when nothing moved", () => {
    expect(activityRecap([], null, now)).toBeNull();
  });
});
