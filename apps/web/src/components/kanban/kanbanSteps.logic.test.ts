import { describe, expect, it } from "vite-plus/test";

import { deriveKanbanStep } from "./kanbanSteps.logic";

const thread = (overrides: Partial<Parameters<typeof deriveKanbanStep>[0]["thread"]> = {}) => ({
  interactionMode: "default" as const,
  latestRun: { id: "run" },
  pullRequests: [],
  ...overrides,
});
const snapshot = (fields: Record<string, unknown>) => ({ snapshot: fields as never });

describe("deriveKanbanStep", () => {
  it("follows a thread from request to ready", () => {
    const at = (t: ReturnType<typeof thread> | null) =>
      deriveKanbanStep({ column: "in_progress", thread: t, isReviewRequest: false });
    expect(at(null)).toBe("request");
    expect(at(thread({ latestRun: null }))).toBe("request");
    expect(at(thread({ interactionMode: "plan" }))).toBe("planning");
    expect(at(thread())).toBe("work");
    expect(at(thread({ pullRequests: [snapshot({ state: "open" })] }))).toBe("review");
    expect(
      at(thread({ pullRequests: [snapshot({ state: "open", checksState: "failing" })] })),
    ).toBe("tests");
    expect(
      at(
        thread({
          pullRequests: [
            snapshot({ state: "open", reviewDecision: "approved", checksState: "passing" }),
          ],
        }),
      ),
    ).toBe("ready");
  });

  it("puts done cards and review requests where they belong", () => {
    expect(deriveKanbanStep({ column: "done", thread: null, isReviewRequest: false })).toBe(
      "ready",
    );
    expect(deriveKanbanStep({ column: "to_review", thread: null, isReviewRequest: true })).toBe(
      "review",
    );
  });
});
