import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { EnvironmentId, IssueTrackerKind, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  newThread: vi.fn(async () => ({ draftId: "draft-1", threadId: "thread-1" })),
  handoff: vi.fn(),
  signals: vi.fn(async () => '{"git":{"branch":"main"},"agentThreads":[]}'),
}));

vi.mock(import("~/hooks/useHandleNewThread"), async (original) => ({
  ...(await original()),
  useNewThreadHandler: (() => state.newThread) as never,
}));
vi.mock(import("../pullRequest/usePullRequestActions"), async (original) => ({
  ...(await original()),
  writeHandoffToComposer: state.handoff as never,
}));
vi.mock(import("../workSignals/readWorkSignals"), () => ({
  readWorkSignals: state.signals as never,
}));

import { AskBoardBox } from "./AskBoardBox";

const ROW = {
  environmentId: EnvironmentId.make("env-1"),
  projectId: ProjectId.make("web"),
  projectTitle: "Vantage",
  tracker: IssueTrackerKind.make("azure-devops"),
  host: "dev.azure.com",
  scope: "acme/Vantage",
  key: "42",
  displayKey: "#42",
  title: "Login fails",
  url: "https://dev.azure.com/acme/Vantage/_workitems/edit/42",
  author: null,
  state: { name: "Active", category: "open" },
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-02T00:00:00Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
} as unknown as EnvironmentIssueEntry;

describe("AskBoardBox", () => {
  it("puts a suggested question, the board and the signals into a new thread's composer", async () => {
    await using _ = await render(<AskBoardBox rows={[ROW]} iteration="Sprint 9" />);
    await userEvent.click(page.getByRole("button", { name: "What's blocking this sprint?" }));
    await vi.waitFor(() => expect(state.handoff).toHaveBeenCalled());
    expect(state.signals).toHaveBeenCalledWith({ environmentId: "env-1", projectId: "web" });
    const [draftId, { prompt }] = state.handoff.mock.calls[0] as unknown as [
      string,
      { prompt: string },
    ];
    expect(draftId).toBe("draft-1");
    expect(prompt).toContain("> What's blocking this sprint?");
    expect(prompt).toContain('"id":"42"');
    expect(prompt).toContain('"iteration":"Sprint 9"');
    expect(prompt).toContain('"branch":"main"');
    expect(prompt).toContain("Answer read-only.");
  });

  it("asks a typed question with Enter and stays off without loaded items", async () => {
    state.handoff.mockClear();
    const first = await render(<AskBoardBox rows={[ROW]} iteration={null} />);
    await userEvent.type(
      page.getByRole("textbox", { name: "Ask the board" }),
      "Who owns #42?{Enter}",
    );
    await vi.waitFor(() => expect(state.handoff).toHaveBeenCalled());
    await first[Symbol.asyncDispose]();

    await using _ = await render(<AskBoardBox rows={[]} iteration={null} />);
    await expect.element(page.getByRole("textbox", { name: "Ask the board" })).toBeDisabled();
  });
});
