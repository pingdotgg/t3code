import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { useComposerDraftStore } from "../../composerDraftStore";
import { GitHubActionsLogExcerpt } from "./GitHubActionsLogExcerpt";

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
