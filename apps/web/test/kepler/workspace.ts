import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import { beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
} from "../fakeEnvironment";
import { openApp } from "../openApp";
import { installStudyFolder } from "./studyFolder";
import { markdownFromWord, wordFromMarkdown } from "../../src/kepler/wordFile";

// Reuse the chat integration suite’s transport and full application boot.
export function registerResearchWorkspaceTests() {
  // A file read left unanswered by an earlier test in this file would stay pending for these.
  beforeAll(() => void installStudyFolder());
  beforeEach(() => localStorage.clear());
  it("launches one supervised chat per selected provider only after review", async () => {
    using _environment = installFakeEnvironment([], {
      providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
    });
    using _folder = installStudyFolder();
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
    await models.selectOptions(page.getByRole("option", { name: /Claude Opus 4\.6/ }));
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
    using _folder = installStudyFolder();
    const calls: unknown[] = [];
    using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (input) => {
      calls.push(input);
      return Effect.never;
    });
    await using _app = await openApp("/");
    await page.getByRole("button", { name: /Manuscript studio/ }).click();
    await page.getByLabelText("Manuscript text").fill("A replication study");
    await page.getByRole("button", { name: "Continue to review" }).click();
    const models = page
      .getByRole("combobox")
      .filter({ has: page.getByRole("option", { name: "Add a reviewer from Providers" }) });
    await models.selectOptions(models.getByRole("option", { name: /gpt-5\.4/i }));
    await models.selectOptions(models.getByRole("option", { name: /Claude Opus 4\.6/ }));
    await page.getByRole("button", { name: "Check before sending" }).click();
    expect(calls).toHaveLength(0);
    await page.getByRole("button", { name: "Send to reviewers" }).click();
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
    using _folder = installStudyFolder();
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
    using _folder = installStudyFolder();
    await page.viewport(390, 844);
    await using _app = await openApp("/");
    await expect.element(page.getByRole("link", { name: "Connect an AI account" })).toBeVisible();
    await page.getByRole("button", { name: /Manuscript studio/ }).click();
    await page.getByLabelText("Manuscript text").fill("");
    await page.getByText("Start from a template").click();
    await page.getByRole("button", { name: "Use template" }).click();
    await expect
      .element(page.getByLabelText("Manuscript text"))
      .toHaveValue(
        "## Abstract\n\n## Introduction\n\n## Methods\n\n## Results\n\n## Discussion\n\n## References\n\n",
      );
    await page.getByLabelText("Manuscript text").fill("An unfinished paper");
    await page.getByRole("button", { name: "Continue to review" }).click();
    await expect.element(page.getByText(/Choose a reviewer to see/)).toBeVisible();
    await page.getByRole("button", { name: /1 · Draft/ }).click();
    await expect.element(page.getByLabelText("Manuscript text")).toHaveValue("An unfinished paper");
  });
  it("moves a study out of the browser once, with one permanent number per source", async () => {
    using _environment = installFakeEnvironment([], { providers: [] });
    using folder = installStudyFolder();
    const key = "kepler:sources:v1:" + ENVIRONMENT_ID + ":" + PROJECT_ID;
    const [a, b] = ["a", "b"].map((id) => ({ id, title: "Paper " + id, text: "Text of " + id }));
    localStorage.setItem(key, JSON.stringify([a, b]));
    const draft = {
      title: "Old study",
      body: "A claim [S1].",
      notes: "",
      template: "IMRaD",
      guide: "General",
      sources: [b],
      artifact: "",
      filename: "",
    };
    localStorage.setItem(key + ":studio:1", JSON.stringify({ draft, history: [] }));
    await using _app = await openApp("/");
    await page.getByRole("button", { name: /Manuscript studio/ }).click();
    await expect.element(page.getByLabelText("Manuscript text")).toHaveValue("A claim [S1].");
    await vi.waitFor(() => expect(folder.json("draft.json")?.sources[0].ref).toBe(1));
    // The manuscript already called paper b [S1], so it keeps that number in the library too.
    expect(folder.json("sources.json")).toMatchObject({
      next: 3,
      items: [
        { id: "a", ref: 2 },
        { id: "b", ref: 1 },
      ],
    });
  });

  it("never writes over a draft that changed elsewhere", async () => {
    using _environment = installFakeEnvironment([], { providers: [] });
    using folder = installStudyFolder();
    await using _app = await openApp("/");
    await page.getByRole("button", { name: /Manuscript studio/ }).click();
    const text = page.getByLabelText("Manuscript text");
    await text.fill("Mine");
    await vi.waitFor(() => expect(folder.json("draft.json")?.body).toBe("Mine"));
    const other = JSON.stringify({ ...folder.json("draft.json"), body: "Theirs" });
    folder.files.set("Kepler/data/draft.json", other);
    await text.fill("Mine again");
    await expect.element(page.getByText(/changed somewhere else/)).toBeVisible();
    expect(folder.files.get("Kepler/data/draft.json")).toBe(other);
    await page.getByRole("button", { name: "Use the file" }).click();
    await expect.element(text).toHaveValue("Theirs");
  });

  it("keeps Word edits and every earlier draft as versions", async () => {
    using _environment = installFakeEnvironment([], { providers: [] });
    using folder = installStudyFolder();
    await using _app = await openApp("/");
    await page.getByRole("button", { name: /Manuscript studio/ }).click();
    const text = page.getByLabelText("Manuscript text");
    const first = "## Results\n\nSleep **helps** recall by 20% [S1].\n\n- one\n- two";
    await text.fill(first);
    await page.getByRole("button", { name: "Create Main.docx" }).click();
    await expect.element(page.getByText("Main.docx now has this draft.")).toBeVisible();
    expect(await markdownFromWord(folder.files.get("Kepler/Main.docx")!)).toBe(first);

    const edited = await wordFromMarkdown("Changed in Word");
    folder.files.set("Kepler/Main.docx", edited);
    await text.fill("Changed in Kepler");
    await page.getByRole("button", { name: "Update Main.docx" }).click();
    await page.getByRole("button", { name: "Bring in Word edits" }).click();
    await expect.element(text).toHaveValue("Changed in Word");
    expect(folder.files.get("Kepler/Main.docx")).toBe(edited);
    const versions = folder.json("versions.json").items as { number: number; file: string }[];
    expect(versions.map((version) => version.number)).toEqual([3, 2, 1]);
    expect(folder.files.get(versions[0]!.file)).toBe(edited);
    expect(folder.json("versions/2.json").body).toBe("Changed in Kepler");
  });
}
