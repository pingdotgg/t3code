import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t2code/contracts/baseSchemas";
import { SpaceBlockId, SpaceCommentId, SpacePageId } from "@t2code/contracts/spaces";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { act, render } from "../../../test/render";

const lineage = { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-1" };
const shell = (id: string, title: string, updatedAt: string) => ({
  environmentId: "env",
  id,
  title,
  archivedAt: null,
  lineage,
  updatedAt,
});

const mocks = vi.hoisted(() => ({
  ask: vi.fn(),
  comments: { writable: true, create: vi.fn(), dispatch: vi.fn() },
  shells: [] as unknown[],
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({
    serverConfig: {
      environment: {
        capabilities: { spaces: { version: 2, features: { agentAsk: true, comments: true } } },
      },
    },
  })) as never,
}));

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useVisibleThreadShells: (() => mocks.shells) as never,
  useProjects: (() => []) as never,
  useAllEnvironmentShellsBootstrapped: () => true,
}));

vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => mocks.ask) as never,
}));

vi.mock(import("~/state/spaces"), async (original) => {
  const actual = await original();
  const permission = Atom.make(true);
  return {
    ...actual,
    spacesEnvironment: {
      ...actual.spacesEnvironment,
      askAgent: { label: "ask", permissionAtom: () => permission },
    } as never,
  };
});

vi.mock(import("../comments/useSpaceCommentActions"), () => ({
  useSpaceCommentActions: (() => mocks.comments) as never,
}));

import { openSpaceAskAgent } from "./askAgentState";
import { SpaceAskAgentDialogHost } from "./SpaceAskAgentDialog";

const environmentId = EnvironmentId.make("env");
const pageId = SpacePageId.make("page");
const blockId = SpaceBlockId.make("intro");
const sent = {
  _tag: "Success",
  value: {
    status: "sent",
    projectId: ProjectId.make("project"),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run"),
  },
};

async function open(target: Parameters<typeof openSpaceAskAgent>[0]) {
  const screen = await render(
    <AppAtomRegistryProvider>
      <SpaceAskAgentDialogHost />
    </AppAtomRegistryProvider>,
    { router: "/" },
  );
  await act(() => openSpaceAskAgent(target));
  return screen;
}

function reset() {
  localStorage.clear();
  mocks.ask.mockReset().mockResolvedValue(sent);
  mocks.comments.create.mockReset().mockResolvedValue({ commentId: SpaceCommentId.make("c1") });
  mocks.comments.dispatch
    .mockReset()
    .mockResolvedValue({ dispatch: { threadId: ThreadId.make("thread-1") } });
  mocks.shells = [
    shell("thread-1", "Fix the intro", "2026-11-14T00:00:00.000Z"),
    shell("thread-2", "Older session", "2026-11-13T00:00:00.000Z"),
  ];
}

describe("Ask agent dialog", () => {
  it("sends the chosen action on a block and remembers the session", async () => {
    reset();
    await using _screen = await open({ environmentId, pageId, blockId, quote: "Hello page" });
    await userEvent.click(page.getByRole("button", { name: "Improve" }));
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(1));
    expect(mocks.ask).toHaveBeenCalledWith({
      environmentId,
      input: {
        environmentId,
        pageId,
        blockId,
        quote: "Hello page",
        prompt: "",
        action: "improve",
        mode: "edit",
        target: { kind: "thread", threadId: "thread-1" },
        creationSource: "web",
        requestId: expect.any(String),
      },
    });
    expect(JSON.parse(localStorage.getItem("t2:spaces:ask-target") ?? "{}")).toEqual({
      env: { kind: "thread", threadId: "thread-1" },
    });
    expect(mocks.comments.create).not.toHaveBeenCalled();
  });

  it("clips a long emoji quote to the contract limit without splitting a pair", async () => {
    reset();
    await using _screen = await open({
      environmentId,
      pageId,
      blockId,
      quote: `a${"😀".repeat(600)}`,
    });
    await userEvent.click(page.getByRole("button", { name: "Improve" }));
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(1));
    const quote: string = mocks.ask.mock.calls[0]?.[0].input.quote;
    expect(quote.length).toBe(1023);
    expect(quote.endsWith("😀")).toBe(true);
  });

  it("keeps the ask as a comment when asked to", async () => {
    reset();
    await using _screen = await open({
      environmentId,
      pageId,
      blockId,
      comment: { blockId, anchor: { kind: "block" } },
    });
    await userEvent.type(page.getByRole("textbox", { name: "What should the agent do?" }), "Tidy");
    await userEvent.click(page.getByRole("checkbox"));
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(mocks.comments.dispatch).toHaveBeenCalledTimes(1));
    expect(mocks.comments.create).toHaveBeenCalledWith(blockId, { kind: "block" }, [
      { text: "Tidy", marks: [] },
    ]);
    expect(mocks.comments.dispatch).toHaveBeenCalledWith("c1", {
      mode: "edit",
      target: { kind: "thread", threadId: "thread-1" },
    });
    expect(mocks.ask).not.toHaveBeenCalled();
  });

  it("does not send while an input method is composing", async () => {
    reset();
    await using _screen = await open({ environmentId, pageId });
    const input = page.getByRole("textbox", { name: "What should the agent do?" });
    await userEvent.type(input, "Shorten");
    const element = input.element();
    element.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
    );
    expect(mocks.ask).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(1));
  });

  it("preselects the remembered session", async () => {
    reset();
    localStorage.setItem(
      "t2:spaces:ask-target",
      JSON.stringify({ env: { kind: "thread", threadId: "thread-2" } }),
    );
    await using _screen = await open({ environmentId, pageId });
    await expect.element(page.getByText("Older session")).toBeVisible();
    await userEvent.type(page.getByRole("textbox", { name: "What should the agent do?" }), "Go");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(1));
    expect(mocks.ask.mock.calls[0]?.[0].input.target).toEqual({
      kind: "thread",
      threadId: "thread-2",
    });
  });
});
