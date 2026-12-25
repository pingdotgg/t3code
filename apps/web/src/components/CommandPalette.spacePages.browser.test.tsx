import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { SpaceId, SpacePageId } from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { spaceAskAgentAtom } from "../spaces/agent/askAgentState";
import { spacePageHistoryAtom } from "../spaces/history/historyState";
import { dispatchCommandPalette, useCommandPaletteStore } from "../commandPaletteStore";

const environmentId = EnvironmentId.make("env");
const summary = (id: string, title: string) => ({
  id: SpacePageId.make(id),
  spaceId: SpaceId.make("space1"),
  title,
  revision: 1,
  rootOrder: null,
  createdAt: "2026-03-01T00:00:00.000Z",
  updatedAt: "2026-03-01T00:00:00.000Z",
});

const mocks = vi.hoisted(() => ({
  searches: [] as Array<{ query: string; prefix?: boolean }>,
  features: {} as Record<string, true>,
  openPage: null as { environmentId: string; pageId: string } | null,
}));

vi.mock(import("@tanstack/react-router"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useParams: ((options: { select?: (params: unknown) => unknown }) =>
      mocks.openPage === null
        ? actual.useParams(options as never)
        : options.select?.(mocks.openPage)) as never,
  };
});

vi.mock(import("../spaces/pageActions"), async (original) => ({
  ...(await original()),
  useSpacesFeatures: (() => mocks.features) as never,
}));

vi.mock(import("../state/spaces"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useSpacesEnvironments: (() => [
      {
        environmentId,
        serverConfig: {
          environment: {
            capabilities: { spaces: { version: 2, features: { search: true, recents: true } } },
          },
        },
      },
    ]) as never,
    spacesEnvironment: {
      ...actual.spacesEnvironment,
      recents: () =>
        Atom.make(
          AsyncResult.success({
            items: [{ page: summary("p-recent", "Recent roadmap") }],
            nextCursor: null,
          }),
        ),
      search: {
        label: "search",
        run: (_registry: unknown, command: { input: { query: string; prefix?: boolean } }) => {
          mocks.searches.push(command.input);
          return Effect.succeed({
            catalogRevision: 1,
            items: [
              { page: summary("p-plan", "Launch plan"), snippet: "" },
              { page: summary("p-plan", "Launch plan"), blockId: "b1", snippet: "" },
            ],
            nextCursor: null,
          });
        },
      },
    } as never,
  };
});

import { CommandPalette } from "./CommandPalette";

function setup() {
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  mocks.searches = [];
  mocks.features = {};
  mocks.openPage = null;
  appAtomRegistry.set(spaceAskAgentAtom, null);
  appAtomRegistry.set(spacePageHistoryAtom, null);
}

describe("CommandPalette Spaces pages", () => {
  it("lists recent pages in the root palette and searches pages after two characters", async () => {
    setup();
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    dispatchCommandPalette({ _tag: "SetOpen", open: true });
    await expect.element(page.getByRole("option", { name: /Recent roadmap/ })).toBeVisible();

    await page.getByPlaceholder(/Search commands/).fill("la");
    const row = page.getByRole("option", { name: /Launch plan/ });
    await expect.element(row).toBeVisible();
    expect(page.getByRole("option", { name: /Launch plan/ }).elements()).toHaveLength(1);
    expect(mocks.searches).toEqual([
      { environmentId, query: "la", prefix: true, limit: expect.any(Number) },
    ]);

    await row.click();
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe("/spaces/env/space1/p-plan"),
    );
  });

  it("opens the page-only view from the space-pages intent", async () => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    dispatchCommandPalette({ _tag: "OpenSpacePages" });
    await expect.element(page.getByPlaceholder("Search pages…")).toHaveFocus();
    await expect.element(page.getByRole("option", { name: /Recent roadmap/ })).toBeVisible();
    expect(page.getByRole("option", { name: /Open Spaces/ }).elements()).toHaveLength(0);

    await page.getByPlaceholder("Search pages…").fill("launch");
    await expect.element(page.getByRole("option", { name: /Launch plan/ })).toBeVisible();
    expect(page.getByRole("option", { name: /Recent roadmap/ }).elements()).toHaveLength(0);
  });

  it("offers Ask agent about this page only on a Spaces page of a server that can ask", async () => {
    setup();
    mocks.openPage = { environmentId, pageId: "p-plan" };
    {
      await using _screen = await render(<CommandPalette>{null}</CommandPalette>, {
        router: "/spaces/env/space1/p-plan",
      });
      dispatchCommandPalette({ _tag: "SetOpen", open: true });
      await expect.element(page.getByRole("option", { name: /Show comments/ })).toBeVisible();
      expect(
        page.getByRole("option", { name: /Ask agent about this page/ }).elements(),
      ).toHaveLength(0);
    }
    useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
    mocks.features = { agentAsk: true };
    {
      await using _screen = await render(<CommandPalette>{null}</CommandPalette>, {
        router: "/spaces/env/space1/p-plan",
      });
      dispatchCommandPalette({ _tag: "SetOpen", open: true });
      await page.getByRole("option", { name: /Ask agent about this page/ }).click();
      await vi.waitFor(() =>
        expect(appAtomRegistry.get(spaceAskAgentAtom)).toEqual({ environmentId, pageId: "p-plan" }),
      );
    }
    useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
    mocks.openPage = null;
    {
      await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
      dispatchCommandPalette({ _tag: "SetOpen", open: true });
      await expect.element(page.getByRole("option", { name: /Open Spaces/ })).toBeVisible();
      expect(
        page.getByRole("option", { name: /Ask agent about this page/ }).elements(),
      ).toHaveLength(0);
    }
  });

  it("offers Show version history only on a Spaces page of a server that keeps versions", async () => {
    setup();
    mocks.openPage = { environmentId, pageId: "p-plan" };
    {
      await using _screen = await render(<CommandPalette>{null}</CommandPalette>, {
        router: "/spaces/env/space1/p-plan",
      });
      dispatchCommandPalette({ _tag: "SetOpen", open: true });
      await expect.element(page.getByRole("option", { name: /Show comments/ })).toBeVisible();
      expect(page.getByRole("option", { name: /Show version history/ }).elements()).toHaveLength(0);
    }
    useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
    mocks.features = { pageHistory: true };
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>, {
      router: "/spaces/env/space1/p-plan",
    });
    dispatchCommandPalette({ _tag: "SetOpen", open: true });
    await page.getByRole("option", { name: /Show version history/ }).click();
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(spacePageHistoryAtom)).toEqual({
        environmentId,
        pageId: "p-plan",
      }),
    );
  });
});
