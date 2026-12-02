import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId, type GitHubActionsRunsPage } from "@t3tools/contracts";
import { getTranslationsSnapshot, GTProvider } from "gt-react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { useComposerDraftStore } from "../../composerDraftStore";
import { GitHubActionsLogExcerpt } from "./GitHubActionsLogExcerpt";
import GitHubActionsPanel from "./GitHubActionsPanel";

vi.mock(import("../../hooks/useNowMinute"), () => ({
  useNowMinute: () => "2026-12-03T12:00",
}));

vi.mock(import("../../state/query"), () => {
  const runs: GitHubActionsRunsPage = {
    repository: "octo/repo",
    nextPage: 2,
    runs: [
      {
        id: 1,
        number: 1,
        attempt: 1,
        name: "CI",
        branch: "main",
        commit: "1234567",
        pullRequests: [],
        status: "completed",
        conclusion: "success",
        createdAt: "2026-12-03T10:00:00Z",
        url: "https://github.com/octo/repo/actions/runs/1",
      },
    ],
  };
  return {
    useEnvironmentQuery: ((atom: unknown) => ({
      data: atom === null ? null : runs,
      dataUpdatedAt: 0,
      error: null,
      failure: null,
      isPending: false,
      isSuccess: true,
      refresh: () => undefined,
    })) as never,
  };
});

it("adds only the selected job output to the current thread's existing draft", async () => {
  const draftTarget = scopeThreadRef(
    EnvironmentId.make("actions-example"),
    ThreadId.make("log-draft"),
  );
  const store = useComposerDraftStore.getState();
  store.setPrompt(draftTarget, "Can you explain this failure?");
  const jobUrl = "https://github.com/octo/repo/actions/runs/1/job/2";
  try {
    await using screen = await render(
      <GitHubActionsLogExcerpt
        draftTarget={draftTarget}
        jobUrl={jobUrl}
        log={{ excerpt: "full", text: "Assertion failed\nUnselected setup output" }}
      />,
    );
    const button = screen.getByRole("button", { name: "Add selection to chat" });
    await expect.element(button).toBeDisabled();
    const output = screen.getByRole("textbox", { name: "Job output" });
    await output.click();
    const field = output.element();
    if (!(field instanceof HTMLTextAreaElement)) throw new Error("Missing log text field");
    field.setSelectionRange(0, "Assertion failed".length);
    await expect.element(button).toBeEnabled();
    await output.click();
    expect(field.selectionStart).toBe(field.selectionEnd);
    await expect.element(button).toBeDisabled();
    field.setSelectionRange(0, "Assertion failed".length);
    await expect.element(button).toBeEnabled();
    await button.click();
    expect(store.getComposerDraft(draftTarget)?.prompt).toBe(
      [
        "Can you explain this failure?",
        "",
        "GitHub Actions job log",
        jobUrl,
        "",
        "```",
        "Assertion failed",
        "```",
        "",
        "",
      ].join("\n"),
    );
  } finally {
    store.setPrompt(draftTarget, "");
  }
});

it("updates the run age when the locale changes without advancing the clock", async () => {
  const environmentId = EnvironmentId.make("actions-example");
  const draftTarget = scopeThreadRef(environmentId, ThreadId.make("log-draft"));
  const panel = (locale: string) => (
    <GTProvider locale={locale}>
      <GitHubActionsPanel
        environmentId={environmentId}
        projectId={ProjectId.make("actions-project")}
        repository="octo/repo"
        repositoryKey="github.com/octo/repo"
        branch="main"
        draftTarget={draftTarget}
        jobLogsSupported
      />
    </GTProvider>
  );
  await getTranslationsSnapshot("en");
  await getTranslationsSnapshot("zh");
  await using screen = await render(panel("en"), { locale: false });
  await expect.element(screen.getByText("2h ago")).toBeVisible();
  await screen.rerender(panel("zh"));
  await expect.element(screen.getByText("2 小时前")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "上一页" })).toBeVisible();
});
