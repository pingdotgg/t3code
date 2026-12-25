import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { SpaceId, SpacePageId } from "@t2code/contracts/spaces";
import type { SpaceRootReorder } from "@t2code/client-runtime/spaces";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  owner: {} as unknown,
  queries: {} as Record<string, unknown>,
  createRootPage: vi.fn(),
  duplicate: vi.fn(),
  navigate: vi.fn(),
  ask: vi.fn(),
  toast: vi.fn(),
  agentAsk: false,
}));

vi.mock(import("@t2code/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: mocks.ask as never,
}));

vi.mock(import("../components/ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: mocks.toast } as never };
});

vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [
    { id: "project", environmentId: "env", title: "T2 Code", archivedAt: null, isScratch: false },
  ]) as never,
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => mocks.navigate) as never,
}));

vi.mock(import("../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((key: string | null) => mocks.queries[key ?? ""] ?? {}) as never,
}));

vi.mock(import("../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({
    connection: { phase: "connected" },
    serverConfig: { environment: { capabilities: { spaces: { version: 2, limits: {} } } } },
  })) as never,
}));

vi.mock(import("../state/spaces"), async (original) => {
  const actual = await original();
  const allowed = { permissionAtom: () => Atom.make(true) };
  return {
    ...actual,
    useSpacesAvailability: () => "writable",
    spacesEnvironment: {
      ...actual.spacesEnvironment,
      createPage: allowed,
      duplicatePage: allowed,
      askAgent: allowed,
      list: () => "catalog",
      pages: () => "pages",
      templates: () => "templates",
    } as never,
  };
});

vi.mock(import("./pageActions"), () => ({
  duplicateSpacePage: ((input: unknown) => {
    mocks.duplicate(input);
    return Promise.resolve(true);
  }) as never,
  useSpacesFeatures: (() => ({ pageDuplicate: true, agentAsk: mocks.agentAsk })) as never,
  setSpacePageTemplate: (() => Promise.resolve(true)) as never,
}));

vi.mock(import("./sessionRuntime"), () => ({
  spaceRootReorder: (() => mocks.owner) as never,
}));

import { CreatePageButton, CreateStatus } from "./SpaceCreateControls";

const environmentId = EnvironmentId.make("env");
const spaceId = SpaceId.make("space");
const created = { id: SpacePageId.make("new"), spaceId };

function setup(snapshot: { busy: boolean; pending: boolean }) {
  const state = {
    busy: snapshot.busy,
    hydrated: true,
    error: null,
    journal: { pending: snapshot.pending ? {} : null },
    libraryResult: { page: created },
  };
  mocks.owner = {
    subscribe: () => () => {},
    getSnapshot: () => state,
    hydrate: async () => {},
    createRootPage: mocks.createRootPage,
  } as unknown as SpaceRootReorder;
  mocks.createRootPage.mockReset();
  mocks.duplicate.mockReset();
  mocks.navigate.mockReset();
  mocks.ask.mockReset();
  mocks.toast.mockReset();
  mocks.agentAsk = false;
  localStorage.clear();
  const loaded = (data: unknown) => ({ data, isSuccess: true, isPending: false, error: null });
  mocks.queries = {
    pages: loaded({ space: { id: spaceId, title: "Space", rootOrderRevision: 1 } }),
    templates: loaded({
      items: [{ page: { id: "template", spaceId: "other", title: "Weekly review" } }],
      nextCursor: null,
    }),
  };
}

describe("CreateStatus", () => {
  it("stays quiet while the operation that owns the pending entry is still running", async () => {
    setup({ busy: true, pending: true });
    await using screen = await render(<CreateStatus environmentId={environmentId} />);
    await expect
      .element(screen.getByText("A library change is waiting for confirmation."))
      .not.toBeInTheDocument();
  });

  it("offers to finish a leftover pending change once nothing is running", async () => {
    setup({ busy: false, pending: true });
    await using screen = await render(<CreateStatus environmentId={environmentId} />);
    await expect
      .element(screen.getByText("A library change is waiting for confirmation."))
      .toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Finish it" })).toBeInTheDocument();
  });
});

describe("From template", () => {
  const ui = (
    <CreatePageButton environmentId={environmentId} spaceId={spaceId} label="Create" fromTemplate />
  );
  const openPicker = async () => {
    await userEvent.click(page.getByRole("button", { name: "More ways to create" }));
    await userEvent.click(page.getByRole("menuitem", { name: "From template…" }));
  };

  it("creates a page from a starter with its blocks", async () => {
    setup({ busy: false, pending: false });
    await using _screen = await render(ui);
    await openPicker();
    await userEvent.click(page.getByRole("button", { name: "Meeting notes" }));
    await vi.waitFor(() => expect(mocks.createRootPage).toHaveBeenCalledTimes(1));
    const [space, title, blocks] = mocks.createRootPage.mock.calls[0] ?? [];
    expect(space).toMatchObject({ id: spaceId });
    expect(title).toBe("Meeting notes");
    expect(blocks.length).toBeGreaterThan(0);
  });

  it("duplicates a user template into the current space", async () => {
    setup({ busy: false, pending: false });
    await using _screen = await render(ui);
    await openPicker();
    await userEvent.click(page.getByRole("button", { name: "Weekly review" }));
    expect(mocks.duplicate).toHaveBeenCalledWith(
      expect.objectContaining({
        page: expect.objectContaining({ id: "template" }),
        includeSubpages: true,
        title: "Weekly review",
        destination: { spaceId },
      }),
    );
    expect(mocks.createRootPage).not.toHaveBeenCalled();
  });
});

describe("Draft with agent", () => {
  const ui = (
    <CreatePageButton environmentId={environmentId} spaceId={spaceId} label="Create" fromTemplate />
  );
  const openDialog = async () => {
    await userEvent.click(page.getByRole("button", { name: "More ways to create" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Draft with agent…" }));
    await userEvent.type(
      page.getByRole("textbox", { name: "What is this page for?" }),
      "Weekly planning for the team",
    );
    await userEvent.click(page.getByRole("button", { name: "Draft", exact: true }));
  };
  const sent = { _tag: "Success", value: { threadId: "thread-1" } };

  it("is offered only when the server supports asking an agent", async () => {
    setup({ busy: false, pending: false });
    await using _screen = await render(ui);
    await userEvent.click(page.getByRole("button", { name: "More ways to create" }));
    await expect
      .element(page.getByRole("menuitem", { name: "Draft with agent…" }))
      .not.toBeInTheDocument();
  });

  it("creates the page, asks for a draft and opens the page", async () => {
    setup({ busy: false, pending: false });
    mocks.agentAsk = true;
    mocks.ask.mockResolvedValue(sent);
    await using _screen = await render(ui);
    await openDialog();
    await vi.waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1));
    expect(mocks.createRootPage).toHaveBeenCalledWith(
      expect.objectContaining({ id: spaceId }),
      "Weekly planning for the team",
    );
    expect(mocks.ask).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      {
        environmentId,
        input: expect.objectContaining({
          pageId: "new",
          prompt: "Weekly planning for the team",
          action: "draft",
          mode: "edit",
          target: { kind: "new", projectId: "project" },
          creationSource: "web",
          requestId: expect.any(String),
        }),
      },
      { reportFailure: false },
    );
    expect(mocks.createRootPage.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.ask.mock.invocationCallOrder[0] ?? 0,
    );
    expect(JSON.parse(localStorage.getItem("t2:spaces:ask-target") ?? "{}")).toEqual({
      env: { kind: "new", projectId: "project" },
    });
  });

  it("keeps the page when the ask fails and retries the same request", async () => {
    setup({ busy: false, pending: false });
    mocks.agentAsk = true;
    mocks.ask
      .mockResolvedValueOnce({ _tag: "Failure", cause: Cause.fail(new Error("no")) })
      .mockResolvedValueOnce(sent);
    await using _screen = await render(ui);
    await openDialog();
    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledTimes(1));
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    const failure = mocks.toast.mock.calls[0]?.[0];
    expect(failure.type).toBe("error");
    failure.actionProps.onClick();
    await vi.waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(2));
    expect(mocks.ask.mock.calls[1]?.[2].input.requestId).toBe(
      mocks.ask.mock.calls[0]?.[2].input.requestId,
    );
    expect(mocks.createRootPage).toHaveBeenCalledTimes(1);
  });
});
