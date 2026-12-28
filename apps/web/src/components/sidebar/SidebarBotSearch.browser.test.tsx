import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useThreadFindStore, closeThreadFind } from "../chat/threadFindStore";
import { RegistryContext } from "@effect/atom-react";
import { BotId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { AppSidebarLayout } from "../AppSidebarLayout";
import {
  createSidebarTestRegistry,
  makeTestLocalBot,
  makeTestThreadShell,
  TEST_ENV_ID,
} from "./sidebarTestFixtures";
const THREAD_PATH = `/${TEST_ENV_ID}/thread-1`;

it.each(["earlier", "latest in split"])(
  "opens the %s bot chat with find on the matched message",
  async (mode) => {
    const threadId = ThreadId.make("thread:bot:past");
    using env = createSidebarTestRegistry({
      botsEnabled: true,
      localBots: [
        {
          ...makeTestLocalBot(1, "Ops Bot"),
          ...(mode === "earlier" ? {} : { latestThreadId: threadId }),
        },
      ],
      threads: [makeTestThreadShell(1, "Code thread")],
    });
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    const hit = {
      threadId,
      projectId: ProjectId.make("bots"),
      source: "assistant" as const,
      snippet: "Check the marigold count",
      messageCreatedAt: null,
    };
    const result = Atom.make(
      AsyncResult.success({
        matches: [
          { ...hit, botId: BotId.make("bot-1") },
          { ...hit, snippet: "Unrelated unscoped result" },
        ],
      }),
    );
    using search = vi.spyOn(orchestrationEnvironment, "threadSearch").mockReturnValue(result);
    await using screen = await render(
      <RegistryContext value={env.registry}>
        <AppSidebarLayout>
          <main />
        </AppSidebarLayout>
      </RegistryContext>,
      { router: THREAD_PATH },
    );
    await userEvent.click(screen.getByRole("button", { name: /^Bots/ }));
    await userEvent.fill(screen.getByRole("searchbox", { name: "Search bots" }), "marigold");
    await expect.element(screen.getByRole("button", { name: /Ops Bot.*marigold/ })).toBeVisible();
    expect(screen.getByText("Unrelated unscoped result").elements()).toHaveLength(0);
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({ input: { query: "marigold", botsOnly: true } }),
    );
    await userEvent.keyboard(mode === "earlier" ? "{Enter}" : "{Alt>}{Enter}{/Alt}");
    await expect.poll(() => useThreadFindStore.getState().query).toBe("marigold");
    expect(useThreadFindStore.getState().threadKey).toContain("past");
    closeThreadFind();
  },
);
