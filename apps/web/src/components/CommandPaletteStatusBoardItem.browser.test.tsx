import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import { makeThreadFixture } from "../test-fixtures";
import type { Thread } from "../types";
import { CommandPalette } from "./CommandPalette";

const harness = vi.hoisted(() => ({
  threads: [] as ReadonlyArray<Thread>,
  copied: [] as Array<string>,
  startTurn: vi.fn(async (_value: unknown) => ({ _tag: "Success" as const, value: undefined })),
  confirm: vi.fn(async (_message: string) => true),
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => [],
  useVisibleThreadShells: () => harness.threads,
  useDelegatedUnderParent: () => new Set<string>(),
}));
vi.mock("../hooks/useCopyToClipboard", async (original) => ({
  ...(await original<typeof import("../hooks/useCopyToClipboard")>()),
  writeTextToClipboard: async (text: string) => {
    harness.copied.push(text);
  },
}));
vi.mock("../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => harness.startTurn,
}));
// Every working fixture last changed five minutes before this, so none reads as hanging.
vi.mock("../hooks/useNowMinute", () => ({ useNowMinute: () => "2026-03-01T00:05" }));
vi.mock("../localApi", async (original) => ({
  ...(await original<typeof import("../localApi")>()),
  readLocalApi: () => ({ dialogs: { confirm: harness.confirm } }),
}));

const working = (id: string, source: Partial<Thread["source"]> = {}): Thread => {
  const thread = makeThreadFixture({
    environmentId: EnvironmentId.make("box-1"),
    id: ThreadId.make(id),
    title: id,
    runtime: {
      status: "running",
      activeRunId: RunId.make(`${id}-run`),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: null,
      lastError: null,
      updatedAt: "2026-03-01T00:00:00.000Z",
    },
  });
  return {
    ...thread,
    source: {
      ...thread.source,
      status: "running",
      activityRunStatus: "running",
      updatedAt: DateTime.makeUnsafe("2026-03-01T00:00:00.000Z"),
      ...source,
    },
  };
};

it("answers where every working chat is from T3's own state, sending nothing", async () => {
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, quickPrompt: "/bro where we at" });
  harness.threads = [
    working("deploys", {
      brief: {
        goal: "Ship the deploy fix",
        next: "Wait for #12 checks",
        updatedAt: "2026-03-01T00:00:00.000Z",
      },
    }),
    working("flaky-tests"),
    working("frozen", { updatedAt: DateTime.makeUnsafe("2026-02-28T23:00:00.000Z") }),
    makeThreadFixture({ environmentId: EnvironmentId.make("box-1"), id: ThreadId.make("idle") }),
  ];
  await using screen = await render(
    <CommandPalette>
      <div />
    </CommandPalette>,
  );

  openCommandPalette({ query: "Status of working chats" });
  await page.getByRole("option", { name: /Status of working chats/ }).click();

  await expect.element(page.getByText("Next: Wait for #12 checks")).toBeVisible();
  await expect.element(page.getByText("flaky-tests", { exact: true })).toBeVisible();
  await expect.element(page.getByText("idle", { exact: true })).not.toBeInTheDocument();
  // The agents' own words stay one row away.
  await expect.element(page.getByText("Send quick prompt anyway")).toBeVisible();
  expect(harness.startTurn).not.toHaveBeenCalled();
  expect(harness.confirm).not.toHaveBeenCalled();

  // A chat silent for an hour mid-run is called out, and the board is one row away.
  await expect.element(page.getByText("1 working chat may be hanging")).toBeVisible();
  await page.getByRole("option", { name: /Open fleet board/ }).click();
  await vi.waitFor(() => expect(screen.router!.state.location.pathname).toBe("/board"));
});

it("shows each chat's own plain status, marks a stale one, and copies the prose with every status", async () => {
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, quickPrompt: "/bro where we at" });
  harness.copied = [];
  harness.threads = [
    working("deploys", {
      brief: {
        goal: "Ship the deploy fix",
        next: "Wait for #12 checks",
        status: "We are shipping the deploy fix.\nOne check is still running.",
        updatedAt: "2026-03-01T00:00:00.000Z",
      },
      // The latest turn began after the brief was set and ran to completion: nobody updated it.
      status: "completed",
      latestRunStartedAt: DateTime.makeUnsafe("2026-03-01T00:01:00.000Z"),
      latestRunCompletedAt: DateTime.makeUnsafe("2026-03-01T00:02:00.000Z"),
    }),
    working("flaky-tests", {
      brief: { goal: "Quiet the flaky tests", next: null, updatedAt: "2026-03-01T00:00:00.000Z" },
    }),
  ];
  await using _screen = await render(
    <CommandPalette>
      <div />
    </CommandPalette>,
  );

  openCommandPalette({ query: "Status of working chats" });
  await page.getByRole("option", { name: /Status of working chats/ }).click();

  await expect
    .element(page.getByText(/We are shipping the deploy fix\. One check is still running\./))
    .toBeVisible();
  await expect
    .element(page.getByText(/out of date: the agent finished a turn without updating it/))
    .toBeVisible();
  // A chat with no prose keeps T3's own digest.
  await expect.element(page.getByText("Quiet the flaky tests")).toBeVisible();

  await page.getByRole("option", { name: /Copy all statuses/ }).click();
  expect(harness.copied).toHaveLength(1);
  expect(harness.copied[0]).toContain(
    "We are shipping the deploy fix.\nOne check is still running.",
  );
});

it("wraps and clamps a long status in the row, since the popover and Copy all carry the full text", async () => {
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, quickPrompt: "/bro where we at" });
  const url = `https://example.com/${"a".repeat(300)}`;
  harness.threads = [
    working("deploys", {
      brief: {
        goal: "Ship the deploy fix",
        next: null,
        status: `The deploy is at ${url}\nOne check is still running.\nNothing for you to do.\nIt should finish soon.`,
        updatedAt: "2026-03-01T00:00:00.000Z",
      },
    }),
  ];
  await using _screen = await render(
    <CommandPalette>
      <div />
    </CommandPalette>,
  );

  openCommandPalette({ query: "Status of working chats" });
  await page.getByRole("option", { name: /Status of working chats/ }).click();

  const row = (await vi.waitUntil(() =>
    document.querySelector<HTMLElement>("[data-command-palette-description]"),
  ))!;
  const style = getComputedStyle(row);
  expect(style.overflowWrap).toBe("anywhere");
  expect(style.getPropertyValue("-webkit-line-clamp")).toBe("3");
  expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
});
