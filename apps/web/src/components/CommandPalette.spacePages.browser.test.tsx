import { EnvironmentId } from "@t2code/contracts";
import { SpaceId, SpacePageId } from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import { Atom, AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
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
});
