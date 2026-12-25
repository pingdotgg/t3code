import { EnvironmentId, ThreadId } from "@t2code/contracts/baseSchemas";
import type { PageContextRecord } from "@t2code/contracts/composerContext";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../test/render";

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("thread");

const mocks = vi.hoisted(() => ({
  sessions: { items: [] } as { items: unknown[] },
  pageSessions: vi.fn(),
  thread: null as unknown,
  sessionsFeature: true,
}));

vi.mock(import("../spaces/useSpaceReferences"), async (original) => {
  const controller = {
    resolve: () =>
      Promise.resolve({ current: () => ({ environmentId, spaceId: "space", pageId: "page" }) }),
    invalidate: () => {},
  };
  return { ...(await original()), useSpaceReferenceController: (() => controller) as never };
});

vi.mock(import("./sidebar/mainAppLocation"), async (original) => ({
  ...(await original()),
  useMainAppThreadRef: (() => mocks.thread) as never,
}));

vi.mock(import("../spaces/pageActions"), async (original) => ({
  ...(await original()),
  useSpacesFeatures: (() => ({ pageSessions: mocks.sessionsFeature })) as never,
}));

vi.mock(import("../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQueryData: ((atom: unknown) => (atom === null ? null : mocks.sessions)) as never,
}));

vi.mock(import("../state/spaces"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    spacesEnvironment: {
      ...actual.spacesEnvironment,
      pageSessions: ((input: unknown) => {
        mocks.pageSessions(input);
        return "sessions";
      }) as never,
    },
  };
});

import { SpaceContextChip } from "./SpaceContextChip";

const record = {
  kind: "page",
  environmentId,
  spaceId: "space",
  pageId: "page",
  title: "Roadmap",
  label: "Roadmap",
  snapshot: { sources: [] },
} as unknown as PageContextRecord;

function setup(input: { reasons?: string[]; pageId?: string; feature?: boolean }) {
  mocks.pageSessions.mockReset();
  mocks.thread = { environmentId, threadId };
  mocks.sessionsFeature = input.feature ?? true;
  mocks.sessions = {
    items: [
      {
        pageId: input.pageId ?? "page",
        threadId,
        reasons: input.reasons ?? ["edited"],
        lastAt: "2026-12-01T00:00:00.000Z",
      },
    ],
  };
}

describe("SpaceContextChip", () => {
  it("says when the open session edited the page", async () => {
    setup({});
    await using screen = await render(<SpaceContextChip record={record} />, { router: "/" });
    await expect.element(screen.getByText("Edited in this session")).toBeInTheDocument();
    expect(mocks.pageSessions).toHaveBeenCalledWith({
      environmentId,
      input: { environmentId, threadId },
    });
  });

  it("stays quiet for a page the session only read, another page, or an older server", async () => {
    for (const input of [{ reasons: ["referenced"] }, { pageId: "other" }, { feature: false }]) {
      setup(input);
      await using screen = await render(<SpaceContextChip record={record} />, { router: "/" });
      await expect.element(screen.getByText("Roadmap")).toBeInTheDocument();
      await expect.element(screen.getByText("Edited in this session")).not.toBeInTheDocument();
    }
  });
});
