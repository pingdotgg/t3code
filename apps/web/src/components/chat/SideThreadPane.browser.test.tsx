import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({ shell: null as unknown }));

vi.mock(import("../ChatView"), () => ({
  default: (() => <input aria-label="Side chat message" />) as never,
}));
vi.mock(
  import("../ThreadRouteView"),
  () => ({ useOpenThreadFamily: () => {}, useThreadLoadFailure: () => null }) as never,
);
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/state/shell"), async (original) => ({
  ...(await original()),
  useEnvironmentShellStatus: () => "live" as const,
}));
vi.mock(import("~/state/threads"), async (original) => {
  const { EMPTY_ENVIRONMENT_THREAD_STATE } = await import("@t3tools/client-runtime/state/threads");
  return {
    ...(await original()),
    useEnvironmentThread: () => ({ ...EMPTY_ENVIRONMENT_THREAD_STATE, status: "deleted" }),
  };
});
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: () => state.shell as never,
  useQuietThreadProjection: () => null,
}));

import SideThreadPane from "./SideThreadPane";

const threadId = ThreadId.make("side");
const parentRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("main"),
};

it("keeps focus in the pane when its side chat is deleted under the user", async () => {
  state.shell = {
    id: threadId,
    title: "Look into it",
    deletedAt: null,
    latestUserMessageAt: null,
    lineage: { sideChat: true, parentThreadId: parentRef.threadId },
  };
  const pane = () => (
    <SideThreadPane
      parentRef={parentRef}
      surface={{ id: "thread:side", kind: "thread", threadId }}
      parentPanel={null as never}
      onClose={() => {}}
    />
  );
  await using screen = await render(pane());
  await page.getByRole("textbox", { name: "Side chat message" }).fill("half a sent");

  state.shell = null;
  await screen.rerender(pane());
  await expect.element(page.getByText("This side chat was deleted.")).toBeInTheDocument();
  await vi.waitFor(() =>
    expect(document.activeElement?.getAttribute("data-side-chat-pane")).toBe(threadId),
  );
});
