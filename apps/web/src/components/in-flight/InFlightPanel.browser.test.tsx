import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { InFlightPanel } from "./InFlightPanel";
import type { InFlightEnvironmentInput } from "@t3tools/client-runtime/state/in-flight";

const NOW_MS = Date.parse("2026-01-01T12:00:00.000Z");
const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");

function thread(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id: ThreadId.make(id),
    projectId,
    title: `Thread ${id}`,
    status: "running" as const,
    updatedAt: DateTime.makeUnsafe("2026-01-01T11:50:00.000Z"),
    archivedAt: null,
    deletedAt: null,
    pendingRuntimeRequest: null,
    hasActionableProposedPlan: false,
    activityRunStartedAt: DateTime.makeUnsafe("2026-01-01T11:30:00.000Z"),
    ...overrides,
  };
}

function environment(overrides: Partial<InFlightEnvironmentInput> = {}): InFlightEnvironmentInput {
  return {
    environmentId,
    label: "Local",
    projects: [{ id: projectId, title: "Project One" }],
    ...overrides,
  };
}

const { navigateMock } = vi.hoisted(() => ({ navigateMock: vi.fn() }));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => navigateMock,
}));

describe("InFlightPanel", () => {
  it("renders grouped items with badges, reasons, and elapsed times", async () => {
    await using _screen = await render(
      <InFlightPanel
        nowMs={NOW_MS}
        environments={[
          environment({
            threads: [
              thread("t-one", { tags: ["bot:bot-1"] }),
              thread("t-two", { status: "waiting" as never, activityRunStartedAt: null }),
            ],
            bots: [
              {
                id: "bot-1" as never,
                name: "Chief",
                projectId,
                threadTag: "bot:bot-1",
              },
            ],
          }),
        ]}
      />,
    );
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("In-flight");
      expect(document.body.textContent).toContain("Thread t-one");
      expect(document.body.textContent).toContain("Thread t-two");
      expect(document.body.textContent).toContain("Project One");
      expect(document.body.textContent).toContain("Chief");
      expect(document.body.textContent).toContain("30m");
    });
    const threadButton = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent === "Thread t-one",
    );
    expect(threadButton).toBeDefined();
    threadButton?.click();
    expect(navigateMock).toHaveBeenCalledWith({
      to: "/bots",
      search: { env: environmentId, bot: "bot-1", thread: ThreadId.make("t-one") },
    });
  });

  it("shows Unknown for a missing reason and missing start time", async () => {
    await using _screen = await render(
      <InFlightPanel
        nowMs={NOW_MS}
        environments={[
          environment({
            threads: [thread("t-bare", { status: "waiting" as never, activityRunStartedAt: null })],
          }),
        ]}
      />,
    );
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Unknown");
    });
  });

  it("clears an item locally and restores it", async () => {
    await using _screen = await render(
      <InFlightPanel
        nowMs={NOW_MS}
        environments={[environment({ threads: [thread("t-clear")] })]}
      />,
    );
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Thread t-clear");
    });
    const clearButton = document.querySelector(
      '[aria-label="Clear Thread t-clear"]',
    ) as HTMLButtonElement | null;
    expect(clearButton).not.toBeNull();
    clearButton?.click();
    await vi.waitFor(() => {
      expect(document.body.textContent).not.toContain("Thread t-clear");
      expect(document.body.textContent).toContain("No active runs in loaded data");
      expect(document.body.textContent).toContain("Restore cleared");
    });
    const restore = Array.from(document.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Restore cleared"),
    );
    restore?.click();
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Thread t-clear");
    });
  });

  it("shows the empty state when nothing is active", async () => {
    await using _screen = await render(
      <InFlightPanel nowMs={NOW_MS} environments={[environment({ threads: [] })]} />,
    );
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("No active runs in loaded data");
    });
  });
});
