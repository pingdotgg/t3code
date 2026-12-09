import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  data: null as unknown,
  inputs: [] as unknown[],
  refresh: vi.fn(),
  openWorkItems: vi.fn(),
  openDaily: vi.fn(),
}));

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [WEB]) as never,
  useQuietThreadShells: (() => []) as never,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: state.data,
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("~/state/workSignals"), async (original) => ({
  ...(await original()),
  dailyUpdates: ((target: { input: unknown }) => {
    state.inputs.push(target.input);
    return null;
  }) as never,
}));
vi.mock(import("./useDailyRefresh"), () => ({
  useDailyRefresh: () => ({ refresh: state.refresh, busy: false, threadId: null }),
}));
vi.mock(import("../sidebar/useAppPageNavigation"), () => ({
  useAppPageNavigation: () =>
    ({ openWorkItems: state.openWorkItems, openDaily: state.openDaily }) as never,
}));

import { DailyPage } from "./DailyPage";

const WEB = {
  environmentId: "env-1",
  id: "web",
  title: "Vantage web",
  repositoryIdentity: {
    canonicalKey: "dev.azure.com/acme/Vantage/_git/web",
    displayName: "acme/Vantage/_git/web",
    provider: "azure-devops",
    owner: "acme",
    name: "web",
  },
};
const SEARCH = { environmentId: EnvironmentId.make("env-1"), projectId: ProjectId.make("web") };
const MARKDOWN = "# Daily update, Fri 4 Dec\n\n- Search (#906): merged.\n\n---\n\n## Details\n";
const RECORD = JSON.stringify({
  date: "2026-12-04",
  generated_at: "2026-12-04T09:00:00Z",
  stories: [
    {
      id: 906,
      title: "Search",
      done: [{ text: "Merged." }],
      in_progress: [{ text: "Filters, not pushed." }],
      blocked: [],
    },
  ],
  new_items: [{ id: 1229, title: "Smoke test" }],
});
const SAVED = {
  setup: null,
  dates: ["2026-12-04", "2026-12-03"],
  selected: { date: "latest", markdown: MARKDOWN, json: RECORD },
};

describe("DailyPage", () => {
  it("says there is no project to show without one", async () => {
    state.data = SAVED;
    await using _ = await render(
      <DailyPage
        search={{ environmentId: SEARCH.environmentId, projectId: ProjectId.make("gone") }}
      />,
    );
    await expect.element(page.getByText("No Azure DevOps project")).toBeVisible();
  });

  it("sets the update as a document by bucket, with earlier days beside it", async () => {
    state.data = SAVED;
    state.inputs = [];
    state.openDaily.mockReset();
    await using _ = await render(<DailyPage search={SEARCH} />);
    await expect.element(page.getByRole("heading", { level: 1, name: "Daily" })).toBeVisible();
    await expect
      .element(page.getByRole("heading", { name: "Daily update, Fri 4 Dec" }))
      .toBeVisible();
    const article = page.getByRole("article");
    for (const [name, count] of [
      ["Done", "1"],
      ["In progress", "1"],
      ["New", "1"],
      ["Blocked", "0"],
    ] as const) {
      await expect
        .element(article.getByRole("heading", { name: `${name}${count}`, exact: true }))
        .toBeVisible();
    }
    await expect.element(article.getByText("Nothing here.")).toBeVisible();
    await userEvent.click(article.getByRole("button", { name: "Open item 906" }).first());
    expect(state.openWorkItems).toHaveBeenCalledWith(expect.objectContaining({ key: "906" }));

    const days = page.getByRole("navigation", { name: "Earlier days" });
    await expect
      .element(days.getByRole("button", { name: "Latest" }))
      .toHaveAttribute("aria-current", "page");
    await userEvent.click(days.getByRole("button", { name: "2026-12-03" }));
    expect(state.openDaily).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectId: "web" }),
      { date: "2026-12-03", standup: false },
    );
    await userEvent.click(page.getByRole("button", { name: "Refresh" }));
    expect(state.refresh).toHaveBeenCalled();
  });

  it("presents standup mode large, without the side list, and Escape leaves it", async () => {
    state.data = SAVED;
    state.openDaily.mockReset();
    await using _ = await render(<DailyPage search={{ ...SEARCH, standup: true }} />);
    await expect
      .element(page.getByRole("button", { name: "Standup" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(page.getByText(/Filters, not pushed/)).toBeVisible();
    // Standup reads out only what there is.
    expect(page.getByRole("heading", { name: /^Blocked/ }).query()).toBeNull();
    expect(page.getByRole("navigation", { name: "Earlier days" }).query()).toBeNull();
    await userEvent.keyboard("{Escape}");
    expect(state.openDaily).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectId: "web" }),
      { date: null, standup: false },
    );
  });

  it("copies the update as plain text by bucket", async () => {
    state.data = SAVED;
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await using _ = await render(<DailyPage search={SEARCH} />);
    await userEvent.click(page.getByRole("button", { name: "Copy" }));
    await expect.element(page.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining("In progress\n- Search (#906): Filters, not pushed."),
    );
    writeText.mockRestore();
  });

  it("says what to set up when the skill is missing", async () => {
    state.data = { setup: "skill-missing", dates: [], selected: null };
    await using _ = await render(<DailyPage search={SEARCH} />);
    await expect.element(page.getByText("Set up the daily-update skill")).toBeVisible();
    await expect
      .element(page.getByText(/Install the daily-update skill in ~\/.agents\/skills\/daily-update/))
      .toBeVisible();
  });
});
