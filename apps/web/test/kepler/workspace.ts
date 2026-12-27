import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
} from "../fakeEnvironment";
import { openApp } from "../openApp";

// Reuse the chat integration suite’s transport and full application boot.
export function registerResearchWorkspaceTests() {
  it("launches one supervised chat per selected provider only after review", async () => {
    using _environment = installFakeEnvironment([], {
      providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
    });
    const calls: unknown[] = [];
    using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (input) => {
      calls.push(input);
      return Effect.never;
    });
    await using _app = await openApp("/");
    await expect.element(page.getByRole("heading", { name: "Research room" })).toBeVisible();
    const models = page.getByRole("combobox", { name: "Add a model" });
    await page.getByLabelText("Research question").fill("Which estimates disagree?");
    await models.selectOptions(page.getByRole("option", { name: /gpt-5\.4/i }));
    await models.selectOptions(page.getByRole("option", { name: /claude-opus-4-6/i }));
    await page.getByRole("button", { name: "Review message" }).click();
    expect(calls).toHaveLength(0);
    await page.getByRole("button", { name: "Send to selected models" }).click();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    for (const instanceId of ["codex", "claudeAgent"]) {
      expect(calls).toContainEqual(
        expect.objectContaining({
          projectId: PROJECT_ID,
          modelSelection: expect.objectContaining({ instanceId }),
          initialMessage: expect.objectContaining({
            text: expect.stringContaining("Which estimates disagree?"),
          }),
          runtimeMode: "approval-required",
          workspaceStrategy: { type: "root" },
        }),
      );
    }
  });

  it("previews distinct manuscript reviewer roles before launching two independent chats", async () => {
    using _environment = installFakeEnvironment([], {
      providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
    });
    const calls: unknown[] = [];
    using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (input) => {
      calls.push(input);
      return Effect.never;
    });
    await using _app = await openApp("/");
    await page.getByText("Manuscript studio", { exact: false }).first().click();
    await page.getByPlaceholder(/Paste your manuscript/).fill("A replication study");
    await page.getByRole("button", { name: "Continue to review" }).click();
    const models = page
      .getByRole("combobox")
      .filter({ has: page.getByRole("option", { name: "Add a reviewer from Providers" }) });
    await models.selectOptions(models.getByRole("option", { name: /gpt-5\.4/i }));
    await models.selectOptions(models.getByRole("option", { name: /claude-opus-4-6/i }));
    await page.getByRole("button", { name: /Preview · review/ }).click();
    expect(calls).toHaveLength(0);
    await page.getByRole("button", { name: "Launch supervised chats" }).click();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    for (const role of ["Methods and design", "Statistics and uncertainty"])
      expect(calls).toContainEqual(
        expect.objectContaining({
          initialMessage: expect.objectContaining({
            text: expect.stringContaining("Role: " + role),
          }),
        }),
      );
  });
  it("keeps a question and evidence while switching tasks without sending them", async () => {
    using _environment = installFakeEnvironment([], {
      providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
    });
    const launch = vi.fn(() => Effect.never);
    using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, launch);
    await page.viewport(1280, 850);
    await using _app = await openApp("/");
    await page.getByRole("button", { name: "Plan a study" }).click();
    await page.getByRole("button", { name: "Select both models" }).click();
    await page.getByRole("button", { name: /^Sources/ }).click();
    await page.getByText("Add excerpt", { exact: true }).click();
    await page.getByLabelText("Citation and page").fill("Field survey p. 5");
    await page.getByLabelText("Source text").fill("Most observations were made at noon.");
    await page.getByRole("button", { name: "Save excerpt" }).click();
    await page.getByRole("checkbox", { name: /Field survey/ }).click();
    await page.getByRole("button", { name: /Back to chat/ }).click();
    await expect
      .element(page.getByLabelText("Research question"))
      .toHaveValue(
        "Help me turn this topic into a testable research question. Ask about my population, comparison and outcome first.",
      );
    await page.getByRole("button", { name: "Review message" }).click();
    await expect.element(page.getByText(/Most observations were made/).last()).toBeVisible();
    expect(launch).not.toHaveBeenCalled();
  });
  it("offers local work without a configured model and shows the next step for a draft", async () => {
    using _environment = installFakeEnvironment([], { providers: [] });
    await page.viewport(390, 844);
    await using _app = await openApp("/");
    await expect.element(page.getByRole("link", { name: "Connect an AI account" })).toBeVisible();
    await page.getByRole("button", { name: /Manuscript studio/ }).click();
    await page.getByPlaceholder(/Paste your manuscript/).fill("");
    await page.getByRole("button", { name: "Use template" }).click();
    await expect
      .element(page.getByLabelText("Manuscript text"))
      .toHaveValue(
        "## Abstract\n\n## Introduction\n\n## Methods\n\n## Results\n\n## Discussion\n\n## References\n\n",
      );
    await page.getByPlaceholder(/Paste your manuscript/).fill("An unfinished paper");
    await page.getByRole("button", { name: "Continue to review" }).click();
    await expect.element(page.getByText(/Choose a reviewer to see/)).toBeVisible();
    await page.getByRole("button", { name: /1 · Draft/ }).click();
    await expect
      .element(page.getByPlaceholder(/Paste your manuscript/))
      .toHaveValue("An unfinished paper");
  });
}
