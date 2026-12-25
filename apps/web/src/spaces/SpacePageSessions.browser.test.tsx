import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { SpacePageId } from "@t2code/contracts/spaces";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage } from "vite-plus/test/browser";

import { render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  features: {} as Record<string, true>,
  sessions: null as unknown,
  shells: new Map<string, unknown>(),
}));

vi.mock(import("./pageActions"), () => ({
  useSpacesFeatures: (() => mocks.features) as never,
}));

vi.mock(import("../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQueryData: ((atom: string | null) =>
    atom === null ? null : mocks.sessions) as never,
}));

vi.mock(import("../state/spaces"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    spacesEnvironment: { ...actual.spacesEnvironment, pageSessions: () => "sessions" } as never,
  };
});

vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  useThreadShell: ((ref: { threadId: string } | null) =>
    ref === null ? null : (mocks.shells.get(ref.threadId) ?? null)) as never,
  useVisibleThreadShells: (() => [...mocks.shells.values()]) as never,
}));

import { SpacePageSessions } from "./SpacePageSessions";

const environmentId = EnvironmentId.make("env");
const pageId = SpacePageId.make("page");
const lastAt = "2026-10-26T00:00:00.000Z";

const shell = (
  id: string,
  title: string,
  run: string | null,
  pending: { approvals?: boolean } = {},
) => ({
  environmentId,
  id,
  title,
  latestRun: run === null ? null : { status: run },
  hasPendingApprovals: pending.approvals === true,
  hasPendingUserInput: false,
});

function setup(sessions: unknown) {
  mocks.features = { pageSessions: true };
  mocks.sessions = sessions;
  mocks.shells = new Map();
}

const render_ = () => render(<SpacePageSessions environmentId={environmentId} pageId={pageId} />);

describe("SpacePageSessions", () => {
  it("is hidden on a server without page sessions", async () => {
    setup({ items: [] });
    mocks.features = {};
    await using screen = await render_();
    expect(screen.container.querySelector("button")).toBeNull();
  });

  it("lists the sessions with their live status and why they are listed", async () => {
    setup({
      items: [
        { pageId, threadId: "t-run", reasons: ["asked", "edited"], lastAt },
        { pageId, threadId: "t-wait", reasons: ["comment"], lastAt },
        { pageId, threadId: "t-done", reasons: ["referenced"], lastAt },
        { pageId, threadId: "t-gone", reasons: ["referenced", "asked"], lastAt },
      ],
    });
    mocks.shells.set("t-run", shell("t-run", "Tidy the notes", "running"));
    mocks.shells.set("t-wait", shell("t-wait", "Needs a yes", "completed", { approvals: true }));
    mocks.shells.set("t-done", shell("t-done", "Finished chat", "completed"));
    await using _screen = await render_();
    await browserPage.getByRole("button", { name: "Sessions, 2 working" }).click();
    const rows = browserPage.getByRole("list", { name: "Sessions" });
    await expect.element(rows).toBeVisible();
    const text = () => rows.element().textContent ?? "";
    expect(text()).toContain("Tidy the notes");
    expect(text()).toMatch(/Working.*Edited this page, Asked about this page/);
    expect(text()).toMatch(/Needs input.*Comment sent/);
    expect(text()).toMatch(/Done.*Referenced in chat/);
    expect(text()).toMatch(/Status unknown.*Asked about this page/);
    expect(document.querySelector("a[href*='t-run']")).not.toBeNull();
  });

  it("says so when no session has used the page", async () => {
    setup({ items: [] });
    await using _screen = await render_();
    await browserPage.getByRole("button", { name: "Sessions" }).click();
    await expect
      .element(browserPage.getByText("No sessions have used this page yet."))
      .toBeVisible();
  });

  it("shows a plain button while no session is working", async () => {
    setup({ items: [{ pageId, threadId: "t-done", reasons: ["edited"], lastAt }] });
    mocks.shells.set("t-done", shell("t-done", "Finished chat", "completed"));
    await using _screen = await render_();
    await expect.element(browserPage.getByRole("button", { name: "Sessions" })).toBeVisible();
  });
});
